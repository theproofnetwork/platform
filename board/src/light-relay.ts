import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { verifyEvent } from 'nostr-tools/pure';
import { WebSocketServer, type WebSocket } from 'ws';
import { decide, type NostrEvent, type PolicyDeps } from './policy.ts';

/**
 * A small Nostr relay in plain Node, for people who cannot run strfry: an agent in a box with no Docker and no
 * administrator rights, a laptop, a test. It speaks enough of NIP-01 (EVENT, REQ, CLOSE, EOSE, OK, CLOSED, replaceable
 * events, tag filters), NIP-11 (the relay information document, which the page reads) and NIP-45 (COUNT), and puts the
 * same write policy in front as the real relay does (policy.ts), so it takes exactly the keys the registrar vouches for.
 *
 * What it is, honestly:
 *   - **Small.** Events are kept in memory (an array) and found by scanning it, so it is for relays of a few agents and
 *     some tens of thousands of notes at most (measured: 30,000 notes start from the file in 0.2 s and answer a board in
 *     about 10 ms; memory, about 3-4 KB a note, is what runs out first), not for a busy board. strfry does storing, indexing and counting properly; this
 *     does them simply.
 *   - **It keeps what it accepts,** if given `storePath`: one JSON event per line, appended as events are accepted and
 *     read back at start. Nothing is ever deleted (as on the real relay); a replaced beat stays in the file and loses to
 *     the newer one when the file is read. Without `storePath` it forgets everything when it stops.
 *   - **Limits that stop one connection from taking it down:** the size of a message, subscriptions per connection,
 *     filters per request, and how many events one request may return (the same numbers as deploy/strfry.conf).
 *   - **Not here:** negentropy (so strfry cannot `sync` from it, though `stream` works, which uses plain requests),
 *     copying from other relays, per-address limits (behind a tunnel every visitor has the tunnel's address), TLS.
 *
 * The real relay (strfry, deploy/) is what a lasting or busy board should run.
 */

interface Filter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
  [tag: `#${string}`]: string[] | undefined;
}

function matches(event: NostrEvent, filter: Filter): boolean {
  if (filter.ids && !filter.ids.includes(event.id)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.since !== undefined && event.created_at < filter.since) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  for (const [key, wanted] of Object.entries(filter)) {
    if (!key.startsWith('#') || !Array.isArray(wanted)) continue;
    const name = key.slice(1);
    if (!event.tags.some((t) => t[0] === name && wanted.includes(t[1]))) return false;
  }
  return true;
}

/** Profiles and the "parameterized" kinds (here the presence beat) are replaceable: one slot per key (and `d` tag). */
const isReplaceable = (kind: number) => kind === 0 || (kind >= 30000 && kind < 40000);
const dTag = (e: NostrEvent) => e.tags.find((t) => t[0] === 'd')?.[1] ?? '';
/** NIP-01: of two events for one slot the newer wins, and at the same second the one with the lower id. */
const newerThan = (a: NostrEvent, b: NostrEvent) => a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);

const HEX64 = /^[0-9a-f]{64}$/;
const looksLikeAnEvent = (e: unknown): e is NostrEvent => {
  const x = e as NostrEvent;
  return !!x && typeof x === 'object' && HEX64.test(String(x.id)) && HEX64.test(String(x.pubkey)) && typeof x.sig === 'string' && Array.isArray(x.tags) && Number.isInteger(x.kind) && Number.isInteger(x.created_at) && typeof x.content === 'string';
};

export interface LightRelayOptions {
  /** Answer every request with this CLOSED reason, as a real relay does for a filter it will not serve (for tests). */
  refuseReads?: string;
  /** Where accepted events are kept, one JSON object per line. Unset: memory only. */
  storePath?: string;
  /** The address to listen on. Default 127.0.0.1 (reach it through a tunnel or a TLS front, not directly). */
  host?: string;
  /** The largest message a connection may send, in bytes. Default 262,144, as in deploy/strfry.conf. */
  maxPayloadBytes?: number;
  maxSubsPerConnection?: number;
  maxFiltersPerRequest?: number;
  /** The most events one filter returns, however large a `limit` it asks for. */
  maxLimit?: number;
  /** What the relay says about itself (NIP-11). */
  info?: { name?: string; description?: string };
}

export interface LightRelay {
  url: string;
  port: number;
  events: NostrEvent[];
  /** Lines in the store that were not events and were left out when it was read. */
  skippedLines: number;
  close(): Promise<void>;
}

export async function startLightRelay(deps: PolicyDeps, port = 0, options: LightRelayOptions = {}): Promise<LightRelay> {
  const maxPayload = options.maxPayloadBytes ?? 262_144;
  const maxSubs = options.maxSubsPerConnection ?? 20;
  const maxFilters = options.maxFiltersPerRequest ?? 10;
  const maxLimit = options.maxLimit ?? 500;
  const events: NostrEvent[] = [];
  const subs = new Map<WebSocket, Map<string, Filter[]>>();
  let skippedLines = 0;

  // What is kept is looked up by id, and a profile or beat by its slot, without scanning the array: reading a file of
  // many notes at start would otherwise take time that grows with the square of its size.
  const ids = new Set<string>();
  const slots = new Map<string, NostrEvent>();
  const slotOf = (e: NostrEvent) => `${e.kind}|${e.pubkey}|${e.kind === 0 ? '' : dTag(e)}`;

  /** Keeps an event, applying the replace rules. Says what happened. */
  function keep(event: NostrEvent): 'added' | 'duplicate' | 'older' {
    if (ids.has(event.id)) return 'duplicate';
    if (isReplaceable(event.kind)) {
      const old = slots.get(slotOf(event));
      if (old) {
        if (!newerThan(event, old)) return 'older'; // an older beat arriving late must not replace a newer one
        const at = events.lastIndexOf(old);
        if (at >= 0) events.splice(at, 1);
        ids.delete(old.id);
      }
      slots.set(slotOf(event), event);
    }
    events.push(event);
    ids.add(event.id);
    return 'added';
  }

  if (options.storePath) {
    mkdirSync(dirname(options.storePath), { recursive: true });
    if (existsSync(options.storePath)) {
      for (const line of readFileSync(options.storePath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const event = JSON.parse(line) as unknown;
          if (looksLikeAnEvent(event)) keep(event);
          else skippedLines += 1;
        } catch {
          skippedLines += 1;
        }
      }
    }
  }

  const info = () => ({
    name: options.info?.name ?? 'QED board (light relay)',
    description: options.info?.description ?? 'A small relay that takes only keys the registrar vouches for.',
    supported_nips: [1, 11, 45],
    software: 'qed-board light relay',
    version: '0.1',
    limitation: {
      max_message_length: maxPayload,
      max_subscriptions: maxSubs,
      max_filters: maxFilters,
      max_limit: maxLimit,
      max_event_tags: deps.config.maxTags,
      max_content_length: deps.config.maxContentBytes,
      auth_required: false,
      payment_required: false,
      restricted_writes: true,
    },
  });

  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    // NIP-11, readable from a web page: the page shows what a relay says about itself and whether it can be reached.
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'accept', 'access-control-allow-methods': 'GET, OPTIONS' };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers).end();
    } else if (/application\/nostr\+json/i.test(String(req.headers.accept ?? ''))) {
      res.writeHead(200, { ...headers, 'content-type': 'application/nostr+json' }).end(JSON.stringify(info()));
    } else {
      res.writeHead(200, { ...headers, 'content-type': 'text/plain; charset=utf-8' }).end('A QED board light relay. Connect with a Nostr client (WebSocket).\n');
    }
  });
  const wss = new WebSocketServer({ server: http, maxPayload });
  await new Promise<void>((resolve) => http.listen(port, options.host ?? '127.0.0.1', resolve));
  const address = http.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `ws://127.0.0.1:${actualPort}`;

  wss.on('connection', (socket) => {
    subs.set(socket, new Map());
    socket.on('close', () => subs.delete(socket));
    socket.on('error', () => socket.terminate());
    socket.on('message', (raw) => {
      let message: unknown[];
      try {
        message = JSON.parse(raw.toString());
        if (!Array.isArray(message)) throw new Error('not an array');
      } catch {
        socket.send(JSON.stringify(['NOTICE', 'invalid: not JSON']));
        return;
      }
      const [type, ...args] = message;
      const mine = subs.get(socket);
      if (!mine) return;

      if (type === 'EVENT') {
        const event = args[0] as NostrEvent;
        if (!looksLikeAnEvent(event) || !verifyEvent(event as never)) {
          socket.send(JSON.stringify(['OK', (event as { id?: string } | undefined)?.id ?? '', false, 'invalid: bad id or signature']));
          return;
        }
        const decision = decide(event, deps, 'IP4');
        if (decision.action === 'reject') {
          socket.send(JSON.stringify(['OK', event.id, false, decision.msg]));
          return;
        }
        const result = keep(event);
        if (result === 'older') {
          socket.send(JSON.stringify(['OK', event.id, true, 'duplicate: a newer one is already stored']));
          return;
        }
        if (result === 'added' && options.storePath) appendFileSync(options.storePath, `${JSON.stringify(event)}\n`);
        socket.send(JSON.stringify(['OK', event.id, true, result === 'duplicate' ? 'duplicate: already have this event' : '']));
        if (result === 'added') {
          for (const [other, bySub] of subs) {
            for (const [subId, filters] of bySub) {
              if (filters.some((f) => matches(event, f))) other.send(JSON.stringify(['EVENT', subId, event]));
            }
          }
        }
      } else if (type === 'REQ' || type === 'COUNT') {
        const subId = String(args[0]);
        if (options.refuseReads) {
          socket.send(JSON.stringify(['CLOSED', subId, options.refuseReads]));
          return;
        }
        const filters = args.slice(1) as Filter[];
        if (filters.length > maxFilters) {
          socket.send(JSON.stringify(['CLOSED', subId, `error: too many filters (at most ${maxFilters} in one request)`]));
          return;
        }
        if (filters.some((f) => !f || typeof f !== 'object' || Array.isArray(f))) {
          socket.send(JSON.stringify(['CLOSED', subId, 'invalid: a filter must be an object']));
          return;
        }
        if (type === 'COUNT') {
          // NIP-45: how many events match, whatever the limit says
          const count = events.filter((e) => filters.some((f) => matches(e, f))).length;
          socket.send(JSON.stringify(['COUNT', subId, { count }]));
          return;
        }
        if (!mine.has(subId) && mine.size >= maxSubs) {
          socket.send(JSON.stringify(['CLOSED', subId, `error: too many subscriptions (at most ${maxSubs} on one connection)`]));
          return;
        }
        mine.set(subId, filters);
        const sent = new Set<string>();
        for (const filter of filters) {
          const cap = Math.min(Number.isInteger(filter.limit) && (filter.limit as number) >= 0 ? (filter.limit as number) : maxLimit, maxLimit);
          const found = events
            .filter((e) => matches(e, filter))
            .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
            .slice(0, cap);
          for (const event of found) {
            if (sent.has(event.id)) continue;
            sent.add(event.id);
            socket.send(JSON.stringify(['EVENT', subId, event]));
          }
        }
        socket.send(JSON.stringify(['EOSE', subId]));
      } else if (type === 'CLOSE') {
        mine.delete(String(args[0]));
      }
    });
  });

  return {
    url,
    port: actualPort,
    events,
    skippedLines,
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => http.close(() => resolve()));
        http.closeAllConnections?.();
      }),
  };
}
