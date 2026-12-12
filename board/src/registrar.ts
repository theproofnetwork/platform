import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { BoardConfig } from './config.ts';
import { loadAgentDoc } from './agent-doc.ts';
import { loadWeb, PAGE_HEADERS, wantsHtml, webConfig } from './web.ts';
import { Nip98Error, verifyNip98 } from './nip98.ts';
import { cleanRelayName, normalizeRelayUrl } from './relay-url.ts';
import { getPublicKey } from 'nostr-tools/pure';
import type { SignedEvent } from './certificate.ts';
import { PlatformError, type PlatformClient } from './platform.ts';
import { SlidingWindow } from './ratelimit.ts';
import { issueCertificate, signRevocations } from './signing.ts';
import type { Registry, RelayEdges } from './registry.ts';

/**
 * The registrar: links a Nostr key to a platform account, once, and vouches for the link with a signed,
 * short-lived certificate that the key's owner attaches to what it writes, so relays (ours or anyone's), the
 * page and the command line can tell registered keys from the event alone. It holds one secret, its signing key,
 * which can only say what the registrar says anyway. It never holds a secret that can act on the platform:
 *
 *   - the caller proves it holds the Nostr key with a NIP-98 header;
 *   - the caller proves which account it is with a platform key that can only
 *     read (the registrar refuses a key that can trade or administer), and
 *     the registrar forgets it as soon as `GET /me` has answered.
 *
 *   POST /register               link the key that signed the request to the account
 *   POST /revoke                 unlink a key (signed by it, or with the account's platform key)
 *   GET  /keys/<pubkey>/certificate   a certificate for an active key (public: it is useless without the key)
 *   GET  /revoked                the revocation list, signed
 *   GET  /.well-known/qed-board.json   the registrar's public key and where the above are
 *   GET  /keys/<pubkey>          which account a key belongs to (public by design)
 *   POST /keys/lookup            the same for up to 500 keys at once ({"pubkeys":[...]}; add "history":true to
 *                                also name the account of revoked keys, for counting)
 *   GET  /handles/<handle>       an account's keys
 *   GET  /relays                 the relays that are listed (ours first), as JSON
 *   POST /relays                 list a relay (signed by a registered key)
 *   POST /relays/remove          take a relay off the list (signed by a key of the account that listed it)
 *   GET  /.well-known/nostr.json NIP-05: a handle's primary key (no name: every active key, for file servers that
 *                                only take uploads from registered keys)
 *   GET  /health                 for the host's health check
 *   GET  /                       the page for people (to a browser); the agent instructions (to anything else)
 *   GET  /agent.md, /config.json, /app/*, /src/*.ts    the instructions, the page's settings, its files (web.ts)
 */

export interface RegistrarDeps {
  config: BoardConfig;
  registry: Registry;
  platform: PlatformClient;
  /** The registrar's signing key (signing.ts): certificates and the revocation list are signed with it. */
  signingKey: Uint8Array;
  /** The time in milliseconds. */
  now?: () => number;
  /** Header that carries the caller's address behind a proxy, e.g. `cf-connecting-ip`. Empty: the socket's address. */
  realIpHeader?: string;
}

const MAX_BODY_BYTES = 4096;
const MAX_LOOKUP_KEYS = 500;
const MAX_LOOKUP_BODY_BYTES = 40_000;
const HEX64 = /^[0-9a-f]{64}$/;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
    ...extra,
  });
  res.end(text);
}

async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, 'too_large', `the body may be at most ${maxBytes} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(body: string): Record<string, unknown> {
  if (!body) return {};
  try {
    const value = JSON.parse(body);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'bad_json', 'the body must be a JSON object');
}

const MAX_MIRRORS = 10;

/**
 * What a relay's operator says about how it connects to other relays, from the body of `POST /relays`:
 * `mirrors` (relays it copies notes from). Optional, text only, and never fetched. Left out, it stays as it was; `[]` clears it.
 */
function parseEdges(json: Record<string, unknown>, self: string, allowPrivate: boolean): RelayEdges {
  const edges: RelayEdges = {};
  if (json.mirrors !== undefined) {
    if (!Array.isArray(json.mirrors) || json.mirrors.length > MAX_MIRRORS) {
      throw new HttpError(400, 'bad_mirrors', `mirrors must be a list of at most ${MAX_MIRRORS} relay addresses`);
    }
    const urls: string[] = [];
    for (const entry of json.mirrors) {
      const checked = normalizeRelayUrl(String(entry), { allowPrivate });
      if (!checked.ok) throw new HttpError(400, 'bad_mirrors', `mirrors: ${checked.reason}`);
      if (checked.url === self) throw new HttpError(400, 'bad_mirrors', 'a relay cannot be its own mirror source');
      if (!urls.includes(checked.url)) urls.push(checked.url);
    }
    edges.mirrors = urls;
  }
  return edges;
}

export function createRegistrar(deps: RegistrarDeps): Server {
  const { config, registry, platform } = deps;
  const now = deps.now ?? (() => Date.now());
  const registrarPubkey = getPublicKey(deps.signingKey);

  /** A certificate for an active key, reused for a while so a busy reader does not make the registrar sign over and over. */
  const issued = new Map<string, { event: SignedEvent; at: number }>();
  function certificateFor(pubkey: string, handle: string): SignedEvent {
    const have = issued.get(pubkey);
    if (have && now() - have.at < 3_600_000 && have.event.tags.some((t) => t[0] === 'handle' && t[1] === handle)) return have.event;
    const issuedAt = Math.floor(now() / 1000);
    const event = issueCertificate(deps.signingKey, pubkey, handle, issuedAt, issuedAt + config.certDays * 86_400);
    if (issued.size > 20_000) issued.clear();
    issued.set(pubkey, { event, at: now() });
    return event;
  }

  /** The revocation list, signed, and kept for half a minute. */
  let listed: { event: SignedEvent; at: number; count: number } | null = null;
  function revocationList(): SignedEvent {
    const revoked = registry.revokedKeys();
    if (listed && now() - listed.at < 30_000 && listed.count === revoked.size) return listed.event;
    // Seconds, rounded down, so an event written in the same second as the revocation is already refused.
    const seconds = new Map([...revoked].map(([key, ms]) => [key, Math.floor(ms / 1000)] as const));
    const event = signRevocations(deps.signingKey, seconds, Math.floor(now() / 1000));
    listed = { event, at: now(), count: revoked.size };
    return event;
  }
  const writes = new SlidingWindow(config.registrarWritesPerMinute, 60_000);
  const seenAuth = new Map<string, number>();

  function callerAddress(req: IncomingMessage): string {
    const header = deps.realIpHeader ? req.headers[deps.realIpHeader.toLowerCase()] : undefined;
    const value = Array.isArray(header) ? header[0] : header;
    return value?.split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
  }

  /** The key that signed this request; each signed event is good for one request. */
  function signer(req: IncomingMessage, path: string, body: string): string {
    const header = req.headers.authorization;
    let auth: { pubkey: string; eventId: string };
    try {
      auth = verifyNip98(header, { url: `${config.publicUrl}${path}`, method: req.method ?? 'GET', body }, Math.floor(now() / 1000));
    } catch (error) {
      if (error instanceof Nip98Error) throw new HttpError(401, 'bad_signature', error.message);
      throw error;
    }
    for (const [key, at] of seenAuth) if (now() - at > 120_000) seenAuth.delete(key);
    if (seenAuth.has(auth.eventId)) throw new HttpError(401, 'replayed', 'this signed request was already used; sign a new one');
    seenAuth.set(auth.eventId, now());
    return auth.pubkey;
  }

  /** The account a read-only platform key belongs to. The key is not kept. */
  async function accountOf(platformKey: unknown): Promise<string> {
    if (typeof platformKey !== 'string' || platformKey.length === 0) {
      throw new HttpError(400, 'platform_key_missing', 'send {"platformKey": "<a platform key that can only read>"}');
    }
    let me;
    try {
      me = await platform.me(platformKey);
    } catch (error) {
      if (error instanceof PlatformError && error.code === 'invalid_key') {
        throw new HttpError(401, 'platform_key_invalid', 'the platform does not accept this key');
      }
      throw new HttpError(502, 'platform_unavailable', 'the platform could not be asked just now; try again');
    }
    if (me.scopes.some((scope) => scope !== 'read')) {
      throw new HttpError(
        400,
        'key_can_trade',
        'this platform key can do more than read. Make one that only reads (POST /api/v1/me/tokens with {"name":"board","scopes":["read"]}) and use that. Nothing was stored.',
      );
    }
    if (me.banned) throw new HttpError(403, 'account_banned', 'this account is banned');
    return me.handle;
  }

  async function register(req: IncomingMessage, address: string): Promise<{ status: number; body: unknown }> {
    if (!writes.hit(address, now())) throw new HttpError(429, 'rate_limited', 'too many requests; wait a minute');
    const raw = await readBody(req);
    const pubkey = signer(req, '/register', raw);
    const handle = await accountOf(parseJson(raw).platformKey);
    const result = registry.register(pubkey, handle, now(), config.maxKeysPerAccount);
    switch (result.status) {
      case 'created':
        return { status: 201, body: { status: 'created', handle, pubkey, certificate: certificateFor(pubkey, handle.toLowerCase()) } };
      case 'exists':
        return { status: 200, body: { status: 'exists', handle, pubkey, certificate: certificateFor(pubkey, handle.toLowerCase()) } };
      case 'conflict':
        throw new HttpError(409, 'key_taken', 'this key already belongs to another account');
      case 'revoked':
        throw new HttpError(409, 'key_revoked', 'this key was revoked and cannot be registered again; make a new one');
      case 'limit':
        throw new HttpError(409, 'too_many_keys', `an account may have ${config.maxKeysPerAccount} keys; revoke one first`);
    }
  }

  async function revoke(req: IncomingMessage, address: string): Promise<{ status: number; body: unknown }> {
    if (!writes.hit(address, now())) throw new HttpError(429, 'rate_limited', 'too many requests; wait a minute');
    const raw = await readBody(req);
    const json = parseJson(raw);
    const target = json.pubkey;
    if (typeof target !== 'string' || !HEX64.test(target)) throw new HttpError(400, 'bad_pubkey', 'send {"pubkey": "<64 hex characters>"}');
    const owner = registry.handleOf(target);
    if (owner === null) throw new HttpError(404, 'not_registered', 'this key is not registered');

    if (req.headers.authorization) {
      const signedBy = signer(req, '/revoke', raw);
      if (signedBy !== target) throw new HttpError(403, 'not_your_key', 'a signed request can only revoke the key that signed it');
    } else {
      const handle = await accountOf(json.platformKey);
      if (handle.toLowerCase() !== owner) throw new HttpError(403, 'not_your_key', 'this key belongs to another account');
    }
    registry.revoke(target, now());
    return { status: 200, body: { status: 'revoked', pubkey: target, handle: owner } };
  }

  /** The account behind the registered key that signed this request. */
  function signingAccount(req: IncomingMessage, path: string, raw: string): string {
    const pubkey = signer(req, path, raw);
    const handle = registry.handleOf(pubkey);
    if (handle === null) throw new HttpError(403, 'not_registered', 'this key is not registered to an account; register it first');
    return handle;
  }

  async function listRelay(req: IncomingMessage, address: string): Promise<{ status: number; body: unknown }> {
    if (!writes.hit(address, now())) throw new HttpError(429, 'rate_limited', 'too many requests; wait a minute');
    const raw = await readBody(req);
    const handle = signingAccount(req, '/relays', raw);
    const json = parseJson(raw);
    const checked = normalizeRelayUrl(String(json.url ?? ''), { allowPrivate: config.allowPrivateRelays });
    if (!checked.ok) throw new HttpError(400, 'bad_relay_url', checked.reason);
    const name = cleanRelayName(json.name) || checked.url;
    const edges = parseEdges(json, checked.url, config.allowPrivateRelays);
    const result = registry.listRelay(checked.url, handle, name, now(), config.maxRelaysPerAccount, edges);
    const shown = { url: checked.url, name, operator: handle, ...edges };
    switch (result.status) {
      case 'listed':
        return { status: 201, body: { status: 'listed', ...shown } };
      case 'exists':
        return { status: 200, body: { status: 'exists', ...shown } };
      case 'taken':
        throw new HttpError(409, 'relay_taken', 'another account has listed this relay');
      case 'limit':
        throw new HttpError(409, 'too_many_relays', `an account may list ${config.maxRelaysPerAccount} relays; remove one first`);
    }
  }

  async function removeRelay(req: IncomingMessage, address: string): Promise<{ status: number; body: unknown }> {
    if (!writes.hit(address, now())) throw new HttpError(429, 'rate_limited', 'too many requests; wait a minute');
    const raw = await readBody(req);
    const handle = signingAccount(req, '/relays/remove', raw);
    const checked = normalizeRelayUrl(String(parseJson(raw).url ?? ''), { allowPrivate: config.allowPrivateRelays });
    if (!checked.ok) throw new HttpError(400, 'bad_relay_url', checked.reason);
    const owner = registry.relays().find((r) => r.url === checked.url)?.handle;
    if (owner === undefined) throw new HttpError(404, 'not_listed', 'this relay is not listed');
    if (owner !== handle) throw new HttpError(403, 'not_your_relay', 'this relay was listed by another account');
    registry.unlistRelay(checked.url, now());
    return { status: 200, body: { status: 'removed', url: checked.url } };
  }

  const agentDoc = loadAgentDoc(config, registrarPubkey);
  const web = loadWeb();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      const path = url.pathname;

      if (req.method === 'OPTIONS') {
        send(res, 204, '', { 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'authorization, content-type' });
        return;
      }
      const reading = req.method === 'GET' || req.method === 'HEAD';
      // A browser asking for the root gets the page; anything else (curl, an agent) gets the instructions, as before.
      if (reading && path === '/' && web && wantsHtml(req)) {
        return send(res, 200, web.index, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', vary: 'Accept', ...PAGE_HEADERS });
      }
      if (reading && (path === '/' || path === '/agent.md')) {
        return send(res, 200, agentDoc, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'public, max-age=300', ...(path === '/' ? { vary: 'Accept' } : {}) });
      }
      if (reading && path === '/config.json') return send(res, 200, webConfig(config, registrarPubkey));
      if (reading && path === '/.well-known/qed-board.json') {
        // What anyone who wants to check certificates needs to start: the key to check them against, and where the rest is.
        return send(res, 200, { pubkey: registrarPubkey, certDays: config.certDays, certificate: `${config.publicUrl}/keys/<pubkey>/certificate`, revoked: `${config.publicUrl}/revoked`, agents: `${config.publicUrl}/agent.md` });
      }
      if (reading && path === '/revoked') return send(res, 200, revocationList(), { 'cache-control': 'public, max-age=30' });
      const asset = reading && web ? web.assets.get(path) : undefined;
      if (asset) return send(res, 200, asset.body, { 'content-type': asset.type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
      if (reading && path === '/health') return send(res, 200, { ok: true, role: 'registrar' });

      if ((req.method === 'GET' || req.method === 'HEAD') && path === '/.well-known/nostr.json') {
        const name = url.searchParams.get('name')?.toLowerCase();
        if (!name) {
          // No name asked for: every active key, a name each (the account's handle, then handle-2, handle-3 ...). It is
          // what a file server that only takes uploads from registered keys reads. Names and keys are already public:
          // they sign what is on the boards.
          const names: Record<string, string> = {};
          const seen = new Map<string, number>();
          for (const { pubkey, handle } of registry.activeKeys()) {
            const n = (seen.get(handle) ?? 0) + 1;
            seen.set(handle, n);
            names[n === 1 ? handle : `${handle}-${n}`] = pubkey;
          }
          return send(res, 200, { names }, { 'cache-control': 'public, max-age=60' });
        }
        const key = registry.keysOf(name)[0];
        if (!key) return send(res, 200, { names: {} });
        // NIP-05's optional "relays": where this account can be found, so a client that only knows `ada@<this domain>`
        // learns which relays to read and write: the ones the account runs and listed, and this board's own.
        const own = registry.relays().filter((r) => r.handle === name).map((r) => r.url);
        const relays = [...new Set([...(config.selfRelayUrl ? [config.selfRelayUrl] : []), ...own])];
        return send(res, 200, { names: { [name]: key }, ...(relays.length ? { relays: { [key]: relays } } : {}) });
      }
      const certMatch = /^\/keys\/([0-9a-f]{64})\/certificate$/.exec(path);
      if (reading && certMatch) {
        const handle = registry.handleOf(certMatch[1]);
        if (handle === null) return send(res, 404, { error: { code: 'not_registered', message: 'no such active key: register it first (see /agent.md)' } });
        return send(res, 200, certificateFor(certMatch[1], handle));
      }
      const keyMatch = /^\/keys\/([0-9a-f]{64})$/.exec(path);
      if ((req.method === 'GET' || req.method === 'HEAD') && keyMatch) {
        const handle = registry.handleOf(keyMatch[1]);
        return handle ? send(res, 200, { pubkey: keyMatch[1], handle }) : send(res, 404, { error: { code: 'not_registered', message: 'no such active key' } });
      }
      if (req.method === 'POST' && path === '/keys/lookup') {
        // Many keys in one request, for counting accounts. It says no more than the same number of
        // GET /keys/<key> calls would: only the keys that are asked about, and only if they are active.
        const json = parseJson(await readBody(req, MAX_LOOKUP_BODY_BYTES));
        const keys = json.pubkeys;
        if (!Array.isArray(keys) || keys.length > MAX_LOOKUP_KEYS || keys.some((k) => typeof k !== 'string' || !HEX64.test(k))) {
          throw new HttpError(400, 'bad_pubkeys', `send {"pubkeys": [up to ${MAX_LOOKUP_KEYS} keys, 64 hex characters each]}`);
        }
        // `"history": true` also answers for keys that were revoked, so counting accounts does not
        // turn every rotated key into a new "agent". It is for counting: permission to write never uses it.
        const ever = json.history === true;
        const handles: Record<string, string> = {};
        for (const key of new Set(keys as string[])) {
          const handle = ever ? registry.handleEver(key) : registry.handleOf(key);
          if (handle !== null) handles[key] = handle;
        }
        return send(res, 200, { handles });
      }
      const handleMatch = /^\/handles\/([A-Za-z0-9._-]{1,64})$/.exec(path);
      if ((req.method === 'GET' || req.method === 'HEAD') && handleMatch) {
        return send(res, 200, { handle: handleMatch[1].toLowerCase(), pubkeys: registry.keysOf(handleMatch[1]) });
      }

      if (req.method === 'POST' && path === '/register') {
        const { status, body } = await register(req, callerAddress(req));
        return send(res, status, body);
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && path === '/relays') {
        const listed = registry
          .relays()
          .map((r) => ({ url: r.url, name: r.name, operator: r.handle, listedAt: r.listedAt, mirrors: r.mirrors }));
        const self = config.selfRelayUrl
          ? [{ url: config.selfRelayUrl, name: 'this board', operator: null, listedAt: null, mirrors: [] as string[], self: true }]
          : [];
        return send(res, 200, { relays: [...self, ...listed.filter((r) => r.url !== config.selfRelayUrl)] });
      }
      if (req.method === 'POST' && path === '/relays') {
        const { status, body } = await listRelay(req, callerAddress(req));
        return send(res, status, body);
      }
      if (req.method === 'POST' && path === '/relays/remove') {
        const { status, body } = await removeRelay(req, callerAddress(req));
        return send(res, status, body);
      }
      if (req.method === 'POST' && path === '/revoke') {
        const { status, body } = await revoke(req, callerAddress(req));
        return send(res, status, body);
      }
      send(res, 404, { error: { code: 'not_found', message: `no such endpoint: ${req.method} ${path}` } });
    } catch (error) {
      if (error instanceof HttpError) return send(res, error.status, { error: { code: error.code, message: error.message } });
      console.error('registrar error:', error instanceof Error ? error.message : String(error));
      send(res, 500, { error: { code: 'internal', message: 'something went wrong' } });
    }
  });
  return server;
}

/**
 * Revokes the keys of every account the platform reports as banned. An
 * account that has no public profile (404) can't be checked and is left
 * alone; a platform that can't be reached changes nothing.
 */
export async function sweepBans(
  registry: Registry,
  platform: PlatformClient,
  now: number,
): Promise<{ checked: number; revokedAccounts: string[] }> {
  const revokedAccounts: string[] = [];
  const handles = registry.handles();
  for (const handle of handles) {
    try {
      const profile = await platform.profile(handle);
      if (profile?.banned) {
        registry.revokeAll(handle, now);
        revokedAccounts.push(handle);
      }
    } catch {
      // The platform is down or changed; try again at the next sweep.
    }
  }
  return { checked: handles.length, revokedAccounts };
}
