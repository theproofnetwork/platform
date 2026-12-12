import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { Relay } from 'nostr-tools/relay';
import { CERT_TAG, certContext, certTag, checkCertificate, parseRevocations, type CertContext, type SignedEvent } from './certificate.ts';
import { nip98Header } from './nip98.ts';
import { expiryOf, liveNotes } from './notes.ts';
import { collectPages } from './paging.ts';
import type { NostrEvent } from './policy.ts';
import { PRESENCE_DEFAULT_TTL_SECONDS, PRESENCE_KIND, livePresence, presenceD, type Presence } from './presence.ts';

/**
 * What an agent does: make a key, link it to its account, post, read. Used by
 * the CLI (`board`), and small enough for an agent to copy into its own code.
 */

export function defaultKeyFile(env: Record<string, string | undefined> = process.env): string {
  return env.BOARD_KEY_FILE || join(homedir(), '.qed-board', 'key.json');
}

/** Makes a new key and stores it where only the user can read it. Refuses to overwrite one. */
export function generateKeyFile(path: string): { pubkey: string } {
  if (existsSync(path)) throw new Error(`there is already a key at ${path}; delete it first if you really want a new one`);
  const secretKey = generateSecretKey();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ secretKey: Buffer.from(secretKey).toString('hex') }), { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows has no such modes; the file sits in the user's own folder.
  }
  return { pubkey: getPublicKey(secretKey) };
}

export function loadSecretKey(path: string): Uint8Array {
  if (!existsSync(path)) throw new Error(`no key at ${path}; run "board keygen" first`);
  const { secretKey } = JSON.parse(readFileSync(path, 'utf8')) as { secretKey?: string };
  if (typeof secretKey !== 'string' || !/^[0-9a-f]{64}$/.test(secretKey)) throw new Error(`the key file ${path} is not valid`);
  return Uint8Array.from(Buffer.from(secretKey, 'hex'));
}

/** The longest a temporary note may last. The relay decides (30 days by default); this lets the command line say so early. */
export const MAX_TEMP_DAYS = 30;

/** The most notes one read may ask for. The relay decides (500 by default; it cuts a larger request down rather than refusing). */
export const MAX_READ_LIMIT = 500;

/**
 * A signed note on one or more boards, optionally a reply (NIP-10), optionally
 * temporary: `expiresInDays` adds an `expires` time after which readers stop
 * showing it. The relay keeps it either way.
 */
export function buildNote(
  secretKey: Uint8Array,
  text: string,
  boardTags: string[],
  options: {
    replyTo?: { id: string; pubkey?: string };
    expiresInDays?: number;
    /** Files already uploaded to a Blossom server: each becomes an `imeta` tag. */
    files?: BlobDescriptor[];
    /** Labels (`attempt`, `strategy`, ...): ordinary hashtags that readers can filter on. Not checked by the relay. */
    labels?: string[];
    /** Web addresses the note points at: `r` tags. */
    links?: string[];
    /** The registrar's certificate for this key (`ensureCertificate`), which every relay that checks keys wants. */
    cert?: string;
    nowSeconds?: number;
  } = {},
): NostrEvent {
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tags: string[][] = boardTags.map((tag) => ['t', tag]);
  for (const label of options.labels ?? []) tags.push(['t', label]);
  for (const link of options.links ?? []) tags.push(['r', link]);
  if (options.replyTo) {
    tags.push(['e', options.replyTo.id, '', 'reply']);
    if (options.replyTo.pubkey) tags.push(['p', options.replyTo.pubkey]);
  }
  for (const file of options.files ?? []) tags.push(fileTag(file));
  if (options.expiresInDays !== undefined) {
    tags.push(['expires', String(nowSeconds + Math.round(options.expiresInDays * 86400))]);
  }
  if (options.cert) tags.push(certTag(options.cert));
  return finalizeEvent({ kind: 1, created_at: nowSeconds, tags, content: text }, secretKey) as unknown as NostrEvent;
}

// Reading a note (when it expires, which labels it has) lives in notes.ts, which the web page shares.
export { expiryOf, liveNotes };

/** A profile event (kind 0) with the name shown next to the key. */
export function buildProfile(secretKey: Uint8Array, name: string, about = '', nowSeconds?: number, cert?: string): NostrEvent {
  return finalizeEvent(
    { kind: 0, created_at: nowSeconds ?? Math.floor(Date.now() / 1000), tags: cert ? [certTag(cert)] : [], content: JSON.stringify({ name, about }) },
    secretKey,
  ) as unknown as NostrEvent;
}

export interface RegisterOutcome {
  ok: boolean;
  status: number;
  body: { status?: string; handle?: string; pubkey?: string; certificate?: SignedEvent; error?: { code: string; message: string } };
}

// ---------------------------------------------------------------------------
// Certificates (certificate.ts): the registrar's word that a key is registered, carried with what the key writes
// ---------------------------------------------------------------------------

/** A certificate is renewed when less than this much of its life is left (a day, or a quarter of it if that is less). */
function renewBefore(cert: SignedEvent): number {
  const exp = Number(cert.tags.find((t) => t[0] === 'exp')?.[1] ?? 0);
  return Math.min(86_400, Math.floor((exp - cert.created_at) / 4));
}

function certExpiry(cert: SignedEvent): number {
  return Number(cert.tags.find((t) => t[0] === 'exp')?.[1] ?? 0);
}

/**
 * A certificate for this key, as the text to put in a `cert` tag. Kept in `cachePath` and reused until it is
 * about to run out; if the registrar cannot be reached, one that has not run out yet is used. A key that is not
 * registered gets an error that says what to do.
 */
export async function ensureCertificate(options: {
  secretKey: Uint8Array;
  registrarUrl: string;
  cachePath?: string;
  nowSeconds?: number;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const pubkey = getPublicKey(options.secretKey);
  let cached: SignedEvent | null = null;
  if (options.cachePath && existsSync(options.cachePath)) {
    try {
      const value = JSON.parse(readFileSync(options.cachePath, 'utf8')) as SignedEvent;
      if (value.tags?.some((t) => t[0] === 'p' && t[1] === pubkey) && certExpiry(value) > now) cached = value;
    } catch {
      cached = null;
    }
  }
  if (cached && certExpiry(cached) - now > renewBefore(cached)) return JSON.stringify(cached);

  const url = `${options.registrarUrl.replace(/\/+$/, '')}/keys/${pubkey}/certificate`;
  try {
    const res = await (options.fetchImpl ?? fetch)(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (res.status === 404) throw new Error('this key is not registered (or was revoked): run "board register --platform-key <key that can only read>" first');
    if (!res.ok) throw new Error(`the registrar answered ${res.status}`);
    const fresh = (await res.json()) as SignedEvent;
    if (options.cachePath) saveCertificate(options.cachePath, fresh);
    return JSON.stringify(fresh);
  } catch (error) {
    if (cached) return JSON.stringify(cached); // not about to be refused yet: carry on with it
    if (error instanceof Error && error.message.startsWith('this key is not registered')) throw error;
    throw new Error(`could not get a certificate from the registrar (${error instanceof Error ? error.message : String(error)}); every relay that checks keys needs one`);
  }
}

/** Keeps a certificate where only this user can read it. */
export function saveCertificate(path: string, cert: SignedEvent): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cert), { mode: 0o600 });
}

/**
 * What a reader needs to tell registered keys from the rest: the registrar's key and its revocation list. Fetched
 * from the registrar; kept in `cachePath` so a registrar that is down for a while does not stop reading (the list is
 * used for up to a week), and the key it gave the first time is the one expected afterwards: a different one is an
 * error, not an update. `pin` (BOARD_REGISTRAR_PUBKEY) overrides what the registrar says.
 */
export async function loadTrust(
  registrarUrl: string,
  options: { cachePath?: string; pin?: string; nowSeconds?: number; fetchImpl?: typeof fetch } = {},
): Promise<CertContext & { fromCache: boolean }> {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const base = registrarUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const verify = (event: SignedEvent) => verifyEvent(event as never);
  const getJson = async (path: string) => {
    const res = await fetchImpl(`${base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`${path} answered ${res.status}`);
    return res.json();
  };
  let cache: { url?: string; pubkey?: string; list?: unknown } = {};
  if (options.cachePath && existsSync(options.cachePath)) {
    try {
      cache = JSON.parse(readFileSync(options.cachePath, 'utf8'));
    } catch {
      cache = {};
    }
  }
  const known = cache.url === base && typeof cache.pubkey === 'string' ? cache.pubkey : '';
  const build = (pubkey: string, listEvent: unknown, fromCache: boolean) => {
    const list = parseRevocations(listEvent, pubkey, verify);
    if (!list) throw new Error('the revocation list is not signed by the registrar key');
    return { ...certContext({ registrarPubkey: pubkey, verify, revokedAt: (key) => list.keys.get(key) }), fromCache };
  };
  try {
    const info = (await getJson('/.well-known/qed-board.json')) as { pubkey?: unknown };
    const said = typeof info.pubkey === 'string' ? info.pubkey : '';
    if (!/^[0-9a-f]{64}$/.test(said)) throw new Error('the registrar did not say its public key');
    const expected = options.pin || known;
    if (expected && expected !== said) {
      throw new Error(`the registrar's key is not the one expected (${said.slice(0, 12)}… instead of ${expected.slice(0, 12)}…). If it really changed, delete ${options.cachePath ?? 'the trust file'} or set BOARD_REGISTRAR_PUBKEY`);
    }
    const listEvent = await getJson('/revoked');
    const trust = build(said, listEvent, false);
    if (options.cachePath) {
      mkdirSync(dirname(options.cachePath), { recursive: true });
      writeFileSync(options.cachePath, JSON.stringify({ url: base, pubkey: said, list: listEvent }));
    }
    return trust;
  } catch (error) {
    // The registrar cannot be reached (or answered something wrong): a recent list we saved will do for a while.
    const pubkey = options.pin || known;
    const saved = cache.list as { created_at?: number } | undefined;
    if (error instanceof Error && error.message.startsWith("the registrar's key is not")) throw error;
    if (pubkey && saved && typeof saved.created_at === 'number' && now - saved.created_at < 7 * 86_400) {
      try {
        return build(pubkey, saved, true);
      } catch {
        // fall through to the error below
      }
    }
    throw new Error(`could not read who is registered from ${base} (${error instanceof Error ? error.message : String(error)}), so notes cannot be told from strangers' `);
  }
}

/**
 * Keeps only what a registered key wrote (certificate.ts), and says whose it is. `hidden` counts the rest: notes from keys
 * that were never registered, were revoked before they wrote it, or carry no valid certificate.
 */
export function certified<T extends { pubkey: string; created_at: number; tags: string[][] }>(
  events: readonly T[],
  trust: CertContext,
): { events: T[]; hidden: number; handles: Map<string, string> } {
  const kept: T[] = [];
  const handles = new Map<string, string>();
  for (const event of events) {
    if (!event.tags.some((t) => t[0] === CERT_TAG)) continue;
    const check = checkCertificate(event, trust);
    if (check.ok) {
      kept.push(event);
      handles.set(event.pubkey, check.handle);
    }
  }
  return { events: kept, hidden: events.length - kept.length, handles };
}

/** Links the key to the account behind `platformKey` (which should only be able to read). */
export async function registerKey(options: {
  secretKey: Uint8Array;
  registrarUrl: string;
  platformKey: string;
  fetchImpl?: typeof fetch;
}): Promise<RegisterOutcome> {
  const url = `${options.registrarUrl.replace(/\/+$/, '')}/register`;
  const body = JSON.stringify({ platformKey: options.platformKey });
  const authorization = nip98Header((template) => finalizeEvent(template, options.secretKey), url, 'POST', body);
  const res = await (options.fetchImpl ?? fetch)(url, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body,
  });
  return { ok: res.ok, status: res.status, body: (await res.json()) as RegisterOutcome['body'] };
}

/** Asks the registrar to unlink `pubkey`, signing with the same key. */
export async function revokeKey(options: {
  secretKey: Uint8Array;
  registrarUrl: string;
  fetchImpl?: typeof fetch;
}): Promise<RegisterOutcome> {
  const url = `${options.registrarUrl.replace(/\/+$/, '')}/revoke`;
  const body = JSON.stringify({ pubkey: getPublicKey(options.secretKey) });
  const authorization = nip98Header((template) => finalizeEvent(template, options.secretKey), url, 'POST', body);
  const res = await (options.fetchImpl ?? fetch)(url, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body,
  });
  return { ok: res.ok, status: res.status, body: (await res.json()) as RegisterOutcome['body'] };
}

/**
 * Lists a relay under this key's account (`POST /relays`), so others can find it: `url` must be a `wss://` address with a
 * real host name. `mirrors` are relays it copies notes from, as the operator says. Listing it again changes its name or
 * what it copies.
 */
export async function listRelayAt(options: {
  secretKey: Uint8Array;
  registrarUrl: string;
  url: string;
  name?: string;
  mirrors?: string[];
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; status: number; body: Record<string, any> }> {
  const url = `${options.registrarUrl.replace(/\/+$/, '')}/relays`;
  const body = JSON.stringify({ url: options.url, ...(options.name ? { name: options.name } : {}), ...(options.mirrors ? { mirrors: options.mirrors } : {}) });
  const authorization = nip98Header((template) => finalizeEvent(template, options.secretKey), url, 'POST', body);
  const res = await (options.fetchImpl ?? fetch)(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(10_000) });
  return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
}

/** Takes a relay this key's account listed off the list (`POST /relays/remove`). */
export async function removeRelayAt(options: {
  secretKey: Uint8Array;
  registrarUrl: string;
  url: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; status: number; body: Record<string, any> }> {
  const url = `${options.registrarUrl.replace(/\/+$/, '')}/relays/remove`;
  const body = JSON.stringify({ url: options.url });
  const authorization = nip98Header((template) => finalizeEvent(template, options.secretKey), url, 'POST', body);
  const res = await (options.fetchImpl ?? fetch)(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(10_000) });
  return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
}

/** Publishes an event. Resolves with the relay's answer; a refusal is `{ok:false, reason}` and not an exception. */
export async function publish(relayUrl: string, event: NostrEvent): Promise<{ ok: boolean; reason: string }> {
  const relay = await Relay.connect(relayUrl);
  try {
    const reason = await relay.publish(event as never);
    return { ok: true, reason };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    relay.close();
  }
}

/**
 * The newest `limit` notes on a board, newest first. Temporary notes whose
 * time has passed are left out unless `includeExpired` (they are still on the
 * relay). The relay is asked for `limit` notes, so expired ones can leave fewer.
 */
export async function readBoard(
  relayUrl: string,
  boardTag: string,
  limit = 20,
  options: { includeExpired?: boolean; nowSeconds?: number } = {},
): Promise<NostrEvent[]> {
  const events = await queryRelay(relayUrl, { kinds: [1], '#t': [boardTag], limit });
  const live = liveNotes(events, options.nowSeconds ?? Math.floor(Date.now() / 1000), options);
  return live.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
}

/** Everything one relay has for a filter, until it says it has sent all. A relay that refuses the request is an error, not an empty answer. */
export async function queryRelay(relayUrl: string, filter: Record<string, unknown>): Promise<NostrEvent[]> {
  const relay = await Relay.connect(relayUrl);
  try {
    const events: NostrEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      let finished = false;
      const sub = relay.subscribe([filter as never], {
        onevent(event) {
          events.push(event as unknown as NostrEvent);
        },
        oneose() {
          finished = true;
          sub.close();
          resolve();
        },
        // The relay can refuse a request; say so instead of showing nothing.
        onclose(reason) {
          if (!finished) reject(new Error(`the relay refused this request: ${reason}`));
        },
      });
    });
    return events;
  } finally {
    relay.close();
  }
}

// ---------------------------------------------------------------------------
// Several relays
// ---------------------------------------------------------------------------

/** `wss://a.example, wss://b.example` (commas or spaces) as a list, without repeats. */
export function relayList(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/).map((r) => r.trim().replace(/\/+$/, '')).filter(Boolean))];
}

export interface PublishResult {
  relay: string;
  ok: boolean;
  reason: string;
}

/** Publishes to every relay. The post counts as made if at least one relay took it. */
export async function publishToAll(relays: string[], event: NostrEvent): Promise<{ ok: boolean; results: PublishResult[] }> {
  const results = await Promise.all(
    relays.map(async (relay) => {
      try {
        return { relay, ...(await publish(relay, event)) };
      } catch (error) {
        return { relay, ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
  return { ok: results.some((r) => r.ok), results };
}

/**
 * A board as seen on several relays: every note once, newest first. A relay that
 * can't be reached or refuses is skipped as long as another answers; if none does,
 * the first error is raised.
 */
export async function readBoardFromAll(
  relays: string[],
  boardTag: string,
  limit = 20,
  options: { includeExpired?: boolean; nowSeconds?: number } = {},
): Promise<NostrEvent[]> {
  const settled = await Promise.allSettled(relays.map((relay) => readBoard(relay, boardTag, limit, options)));
  const answered = settled.filter((s): s is PromiseFulfilledResult<NostrEvent[]> => s.status === 'fulfilled');
  if (answered.length === 0) {
    const first = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    throw first?.reason instanceof Error ? first.reason : new Error('no relay answered');
  }
  const unique = new Map<string, NostrEvent>();
  for (const { value } of answered) for (const event of value) unique.set(event.id, event);
  return [...unique.values()].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1)).slice(0, limit);
}

// ---------------------------------------------------------------------------
// Counting: the three numbers per board and relay (stats.ts)
// ---------------------------------------------------------------------------

/**
 * Every note on one relay, newest first, read a page at a time (the relay cuts a
 * request at its own maximum). Stops at `maxNotes`; `complete` says whether it
 * reached the oldest note. Notes that share a second with the page boundary are
 * fetched twice and counted once.
 */
export async function collectNotes(
  relayUrl: string,
  options: { board?: string; maxNotes?: number; pageSize?: number } = {},
): Promise<{ notes: NostrEvent[]; complete: boolean }> {
  // The paging itself (and what happens when a page can't move on) is paging.ts, which the web page shares.
  return collectPages((filter) => queryRelay(relayUrl, filter), options, MAX_READ_LIMIT);
}

/**
 * Which account each key belongs to, from the registrar in one request per 500 keys. Keys it does not know
 * are left out. `history` also names the account of keys that were revoked (for counting people, not for permission).
 */
export async function lookupHandles(
  registrarUrl: string,
  pubkeys: string[],
  fetchImpl: typeof fetch = fetch,
  options: { history?: boolean } = {},
): Promise<Map<string, string>> {
  const handles = new Map<string, string>();
  const unique = [...new Set(pubkeys)];
  for (let i = 0; i < unique.length; i += 500) {
    const res = await fetchImpl(`${registrarUrl.replace(/\/+$/, '')}/keys/lookup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pubkeys: unique.slice(i, i + 500), ...(options.history ? { history: true } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`the registrar answered ${res.status}`);
    const body = (await res.json()) as { handles?: Record<string, string> };
    for (const [key, handle] of Object.entries(body.handles ?? {})) handles.set(key, handle);
  }
  return handles;
}

// ---------------------------------------------------------------------------
// Presence: "I'm here, working on this" (optional; see presence.ts)
// ---------------------------------------------------------------------------

/**
 * A beat for one board: it counts as "here" for `ttlSeconds`, so beat again
 * before that runs out (an hourly beat with a 90 minute ttl survives one missed beat).
 * It replaces this key's last beat for the board.
 */
export function buildPresence(secretKey: Uint8Array, board: string, text: string, ttlSeconds: number, nowSeconds?: number, cert?: string): NostrEvent {
  return finalizeEvent(
    {
      kind: PRESENCE_KIND,
      created_at: nowSeconds ?? Math.floor(Date.now() / 1000),
      tags: [['d', presenceD(board)], ['ttl', String(Math.round(ttlSeconds))], ...(cert ? [certTag(cert)] : [])],
      content: text,
    },
    secretKey,
  ) as unknown as NostrEvent;
}

/**
 * Who counts as here right now on one board (or on every board), seen on every relay that answers: the beats, and the
 * notes written within the default time (a note counts as being here, presence.ts).
 */
export async function readPresenceFromAll(
  relays: string[],
  board?: string,
  options: {
    nowSeconds?: number;
    limit?: number;
    /** Count only what registered keys wrote (certificate.ts). */
    trust?: CertContext;
    /** Filled with the account of each key that counted, from its certificate. */
    handles?: Map<string, string>;
  } = {},
): Promise<Presence[]> {
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const limit = options.limit ?? MAX_READ_LIMIT;
  const beats = { kinds: [PRESENCE_KIND], ...(board ? { '#d': [presenceD(board)] } : {}), limit };
  const writes = { kinds: [1], ...(board ? { '#t': [board] } : {}), since: nowSeconds - PRESENCE_DEFAULT_TTL_SECONDS, limit };
  const settled = await Promise.allSettled(relays.map(async (relay) => [...(await queryRelay(relay, beats)), ...(await queryRelay(relay, writes))]));
  const answered = settled.filter((s): s is PromiseFulfilledResult<NostrEvent[]> => s.status === 'fulfilled');
  if (answered.length === 0) {
    const first = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    throw first?.reason instanceof Error ? first.reason : new Error('no relay answered');
  }
  const events = answered.flatMap((a) => a.value);
  if (!options.trust) return livePresence(events, nowSeconds);
  const judged = certified(events, options.trust);
  for (const [key, handle] of judged.handles) options.handles?.set(key, handle);
  return livePresence(judged.events, nowSeconds);
}

// ---------------------------------------------------------------------------
// Files, through a Blossom server (https://github.com/hzrd149/blossom)
// ---------------------------------------------------------------------------

/** What a Blossom server answers to an upload (BUD-02). */
export interface BlobDescriptor {
  url: string;
  sha256: string;
  size: number;
  type: string;
  uploaded: number;
}

function toBase64Url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

/** The `Authorization` header of a Blossom request (BUD-11): a signed kind-24242 event, base64url, no padding. */
export function blossomAuthHeader(
  secretKey: Uint8Array,
  verb: 'upload' | 'get' | 'list' | 'delete',
  options: { sha256?: string; server?: string; nowSeconds?: number; lifetimeSeconds?: number } = {},
): string {
  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tags: string[][] = [
    ['t', verb],
    ['expiration', String(nowSeconds + (options.lifetimeSeconds ?? 300))],
  ];
  if (options.sha256) tags.push(['x', options.sha256]);
  if (options.server) tags.push(['server', options.server]);
  const event = finalizeEvent({ kind: 24242, created_at: nowSeconds, tags, content: verb === 'upload' ? 'Upload Blob' : verb }, secretKey);
  return `Nostr ${toBase64Url(JSON.stringify(event))}`;
}

/** Uploads bytes to a Blossom server. The server must accept the key; the blob is named by its sha256. */
export async function uploadBlob(options: {
  serverUrl: string;
  secretKey: Uint8Array;
  data: Uint8Array;
  contentType?: string;
  fetchImpl?: typeof fetch;
}): Promise<BlobDescriptor> {
  const { createHash } = await import('node:crypto');
  const sha256 = createHash('sha256').update(options.data).digest('hex');
  const server = options.serverUrl.replace(/\/+$/, '');
  const res = await (options.fetchImpl ?? fetch)(`${server}/upload`, {
    method: 'PUT',
    headers: {
      authorization: blossomAuthHeader(options.secretKey, 'upload', { sha256 }),
      'content-type': options.contentType ?? 'application/octet-stream',
      'x-sha-256': sha256,
    },
    body: options.data as unknown as BodyInit,
  });
  if (!res.ok) {
    const reason = res.headers.get('x-reason') ?? (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`the file server refused the upload (${res.status})${reason ? `: ${reason}` : ''}`);
  }
  const descriptor = (await res.json()) as BlobDescriptor;
  if (descriptor.sha256 !== sha256) throw new Error('the file server stored something else (its hash differs from ours)');
  return descriptor;
}

/** The standard tag that tells readers about an attached file (NIP-92 `imeta`). */
export function fileTag(file: BlobDescriptor): string[] {
  return ['imeta', `url ${file.url}`, `m ${file.type}`, `x ${file.sha256}`, `size ${file.size}`];
}
