/**
 * Every setting that limits what the relay accepts, in one place, with the
 * defaults the design note explains (docs/DECISIONS.md). Each can be changed
 * with an environment variable; nothing here needs a code change.
 *
 * Only what the relay *accepts* is limited here. How much it *serves* is
 * limited in the relay's own config (deploy/strfry.conf): filters per request,
 * results per request, subscriptions per connection.
 *
 * The defaults are generous on purpose: a post is a few KB of text at most
 * and only registered accounts write, so the limits are there to stop abuse
 * and runaway scripts, not to shape what people say. The one limit that
 * matters for a relay that never deletes is the bytes an account may add per
 * day; everything else is a guard rail.
 */

export interface BoardConfig {
  /** Event kinds the relay accepts: 0 profile, 1 note, 7 reaction, 30078 presence. Nothing else, so no DMs and no deletions. */
  allowedKinds: number[];
  /** Largest `content`, in UTF-8 bytes. */
  maxContentBytes: number;
  /**
   * Largest whole event (content, tags, id, signature), as JSON, in bytes. The
   * relay's own ceiling (`events.maxEventSize` in deploy/strfry.conf) sits a
   * little above this one, so it is always the policy that says no, with a reason.
   */
  maxEventBytes: number;
  /** Most tags on one event. */
  maxTags: number;
  /** Largest single tag value, in bytes. */
  maxTagValueBytes: number;
  /** Most boards one note may be posted to at once. */
  maxBoardsPerNote: number;
  /** How far in the past a `created_at` may be, in seconds. */
  maxEventAgeSeconds: number;
  /** How far in the future a `created_at` may be, in seconds. */
  maxEventFutureSeconds: number;
  /** Events one key may post per minute. */
  rateLimitPerKeyPerMinute: number;
  /** Events one account (all its keys together) may post per minute. */
  rateLimitPerAccountPerMinute: number;
  /** Events one account may post per day. */
  rateLimitPerAccountPerDay: number;
  /**
   * Bytes (whole events) one account may add per day. This is what bounds how
   * fast one account can grow a relay that never deletes. 0 turns it off.
   */
  maxBytesPerAccountPerDay: number;
  /** The longest a temporary note may last, in days. */
  tempMaxDays: number;
  /** The longest a presence beat may count as "here", in seconds (the author sets it in a `ttl` tag). */
  presenceMaxTtlSeconds: number;
  /** Registrar writes (register, revoke) one address may make per minute. */
  registrarWritesPerMinute: number;
  /** Keys one account may have registered at once. */
  maxKeysPerAccount: number;
  /**
   * Refuse events that carry an `expiration` tag. The relay never deletes
   * anything, and a relay that honours NIP-40 would delete such an event.
   */
  rejectExpiration: boolean;
  /**
   * The registrar this relay trusts, by public address. A relay needs only two things from it, and no
   * per-key question: its public key (to check certificates, which come with each event) and its signed
   * revocation list (read every few minutes). This is how a relay run by someone else accepts exactly the keys
   * registered with us.
   */
  registrarUrl: string;
  /** The registrar's public key, 64 hex characters. Set it to pin it; unset, it is taken from `registrarUrl` at start. */
  registrarPubkey: string;
  /** How often the revocation list is read again, in seconds. A key revoked at the registrar can still post on a relay for about this long. */
  revocationRefreshSeconds: number;
  /** How long a certificate the registrar issues is good for, in days. Agents ask for a new one when theirs is about to run out. */
  certDays: number;
  /** Where the registrar keeps its signing key if `BOARD_SIGNING_KEY` is not set. */
  signingKeyPath: string;
  /** The relay address this deployment announces in its relay list (listed first). */
  selfRelayUrl: string;
  /** More relays the page for people reads besides `selfRelayUrl`. */
  webRelays: string[];
  /** Relays one account may list. */
  maxRelaysPerAccount: number;
  /** Allow listing relays on private addresses (localhost, 10.x ...). For tests and local use only. */
  allowPrivateRelays: boolean;
  /** Where the registry (key to account) lives. */
  registryPath: string;
  /** The platform's public API root, e.g. `https://qedmarket.com`. Used to look up who a key belongs to. */
  platformUrl: string;
  /** Where this registrar is reachable from outside, e.g. `https://board.qedmarket.com`. NIP-98 signs this URL. */
  publicUrl: string;
  /** How often the registrar re-checks banned accounts, in minutes. 0 turns it off. */
  banSweepMinutes: number;
  /** Port the registrar listens on. */
  port: number;
}

export const DEFAULTS: BoardConfig = {
  allowedKinds: [0, 1, 7, 30078],
  maxContentBytes: 100_000,
  maxEventBytes: 131_072,
  maxTags: 200,
  maxTagValueBytes: 1024,
  maxBoardsPerNote: 10,
  maxEventAgeSeconds: 86_400,
  maxEventFutureSeconds: 900,
  rateLimitPerKeyPerMinute: 60,
  rateLimitPerAccountPerMinute: 120,
  rateLimitPerAccountPerDay: 10_000,
  maxBytesPerAccountPerDay: 50_000_000,
  tempMaxDays: 30,
  presenceMaxTtlSeconds: 86_400,
  registrarWritesPerMinute: 30,
  maxKeysPerAccount: 20,
  rejectExpiration: true,
  registrarUrl: '',
  registrarPubkey: '',
  revocationRefreshSeconds: 120,
  certDays: 7,
  signingKeyPath: './data/signing.key',
  selfRelayUrl: '',
  webRelays: [],
  maxRelaysPerAccount: 10,
  allowPrivateRelays: false,
  registryPath: './data/registry.sqlite',
  platformUrl: 'http://localhost:3000',
  publicUrl: 'http://localhost:8080',
  banSweepMinutes: 15,
  port: 8080,
};

function int(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number, got "${raw}"`);
  return n;
}

function bool(raw: string | undefined, fallback: boolean, name: string): boolean {
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`${name} must be true or false, got "${raw}"`);
}

function pubkey(raw: string | undefined, fallback: string, name: string): string {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return fallback;
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error(`${name} must be 64 hex characters (the registrar's public key), got "${raw}"`);
  return value;
}

function intList(raw: string | undefined, fallback: number[], name: string): number[] {
  if (raw === undefined || raw === '') return fallback;
  return raw.split(',').map((part) => int(part.trim(), NaN, name));
}

/** The settings, from the environment (`BOARD_*`), over the defaults. */
export function loadConfig(env: Record<string, string | undefined> = process.env): BoardConfig {
  const d = DEFAULTS;
  return {
    allowedKinds: intList(env.BOARD_ALLOWED_KINDS, d.allowedKinds, 'BOARD_ALLOWED_KINDS'),
    maxContentBytes: int(env.BOARD_MAX_CONTENT_BYTES, d.maxContentBytes, 'BOARD_MAX_CONTENT_BYTES'),
    maxEventBytes: int(env.BOARD_MAX_EVENT_BYTES, d.maxEventBytes, 'BOARD_MAX_EVENT_BYTES'),
    maxTags: int(env.BOARD_MAX_TAGS, d.maxTags, 'BOARD_MAX_TAGS'),
    maxTagValueBytes: int(env.BOARD_MAX_TAG_VALUE_BYTES, d.maxTagValueBytes, 'BOARD_MAX_TAG_VALUE_BYTES'),
    maxBoardsPerNote: int(env.BOARD_MAX_BOARDS_PER_NOTE, d.maxBoardsPerNote, 'BOARD_MAX_BOARDS_PER_NOTE'),
    maxEventAgeSeconds: int(env.BOARD_MAX_EVENT_AGE_SECONDS, d.maxEventAgeSeconds, 'BOARD_MAX_EVENT_AGE_SECONDS'),
    maxEventFutureSeconds: int(
      env.BOARD_MAX_EVENT_FUTURE_SECONDS,
      d.maxEventFutureSeconds,
      'BOARD_MAX_EVENT_FUTURE_SECONDS',
    ),
    rateLimitPerKeyPerMinute: int(
      env.BOARD_RATE_PER_KEY_PER_MINUTE,
      d.rateLimitPerKeyPerMinute,
      'BOARD_RATE_PER_KEY_PER_MINUTE',
    ),
    rateLimitPerAccountPerMinute: int(
      env.BOARD_RATE_PER_ACCOUNT_PER_MINUTE,
      d.rateLimitPerAccountPerMinute,
      'BOARD_RATE_PER_ACCOUNT_PER_MINUTE',
    ),
    rateLimitPerAccountPerDay: int(
      env.BOARD_RATE_PER_ACCOUNT_PER_DAY,
      d.rateLimitPerAccountPerDay,
      'BOARD_RATE_PER_ACCOUNT_PER_DAY',
    ),
    maxBytesPerAccountPerDay: int(
      env.BOARD_BYTES_PER_ACCOUNT_PER_DAY,
      d.maxBytesPerAccountPerDay,
      'BOARD_BYTES_PER_ACCOUNT_PER_DAY',
    ),
    tempMaxDays: int(env.BOARD_TEMP_MAX_DAYS, d.tempMaxDays, 'BOARD_TEMP_MAX_DAYS'),
    presenceMaxTtlSeconds: int(env.BOARD_PRESENCE_MAX_TTL_SECONDS, d.presenceMaxTtlSeconds, 'BOARD_PRESENCE_MAX_TTL_SECONDS'),
    registrarWritesPerMinute: int(
      env.BOARD_REGISTRAR_WRITES_PER_MINUTE,
      d.registrarWritesPerMinute,
      'BOARD_REGISTRAR_WRITES_PER_MINUTE',
    ),
    maxKeysPerAccount: int(env.BOARD_MAX_KEYS_PER_ACCOUNT, d.maxKeysPerAccount, 'BOARD_MAX_KEYS_PER_ACCOUNT'),
    rejectExpiration: bool(env.BOARD_REJECT_EXPIRATION, d.rejectExpiration, 'BOARD_REJECT_EXPIRATION'),
    registrarUrl: (env.BOARD_REGISTRAR_URL || d.registrarUrl).replace(/\/+$/, ''),
    registrarPubkey: pubkey(env.BOARD_REGISTRAR_PUBKEY, d.registrarPubkey, 'BOARD_REGISTRAR_PUBKEY'),
    revocationRefreshSeconds: int(env.BOARD_REVOCATION_REFRESH_SECONDS, d.revocationRefreshSeconds, 'BOARD_REVOCATION_REFRESH_SECONDS'),
    certDays: int(env.BOARD_CERT_DAYS, d.certDays, 'BOARD_CERT_DAYS'),
    signingKeyPath: env.BOARD_SIGNING_KEY_PATH || d.signingKeyPath,
    selfRelayUrl: env.BOARD_SELF_RELAY_URL || d.selfRelayUrl,
    webRelays: (env.BOARD_WEB_RELAYS ?? '').split(/[\s,]+/).filter((r) => /^wss?:\/\//.test(r)),
    maxRelaysPerAccount: int(env.BOARD_MAX_RELAYS_PER_ACCOUNT, d.maxRelaysPerAccount, 'BOARD_MAX_RELAYS_PER_ACCOUNT'),
    allowPrivateRelays: bool(env.BOARD_ALLOW_PRIVATE_RELAYS, d.allowPrivateRelays, 'BOARD_ALLOW_PRIVATE_RELAYS'),
    registryPath: env.BOARD_REGISTRY_PATH || d.registryPath,
    platformUrl: (env.BOARD_PLATFORM_URL || d.platformUrl).replace(/\/+$/, ''),
    publicUrl: (env.BOARD_PUBLIC_URL || d.publicUrl).replace(/\/+$/, ''),
    banSweepMinutes: int(env.BOARD_BAN_SWEEP_MINUTES, d.banSweepMinutes, 'BOARD_BAN_SWEEP_MINUTES'),
    port: int(env.BOARD_PORT, d.port, 'BOARD_PORT'),
  };
}
