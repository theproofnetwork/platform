import { boardsOf } from './boards.ts';
import { checkCertificate, type CertContext } from './certificate.ts';
import type { BoardConfig } from './config.ts';
import { checkPresence, PRESENCE_KIND } from './presence.ts';
import type { SlidingWindow } from './ratelimit.ts';

/**
 * The relay's write policy: which events it stores. Pure decisions over an
 * event and a few lookups, so every rule is a unit test. The relay (strfry)
 * asks once per event, through `policy-plugin.ts`.
 *
 * The rules, in the order they are checked (the first that fails answers):
 *   1. the kind is one we accept (profile, note, reaction, presence beat);
 *   2. `created_at` is within the window (said before the certificate, so a clock that is wrong is told so);
 *   3. the event carries a certificate from the registrar for the author's key (certificate.ts), good at the
 *      time the event says it was written, and the key was not revoked before then;
 *   4. the size limits hold;
 *   5. no `expiration` tag (the relay never deletes anything);
 *   6. a note names a board, spelled right; a note may carry an `expires`
 *      time (a label that tells readers to stop showing it; nothing is deleted),
 *      within the allowed span, and only a note may; a presence beat names a
 *      board in its `d` tag and says how long it counts (`ttl`);
 *   7. the key and its account are under their rate limits (per minute, and per
 *      day for the account, in events and in bytes, because the relay never
 *      deletes and so can only grow).
 *
 * Events that arrive from another relay (sources `Stream` and `Sync`) are held to
 * the same rules about what they are and who wrote them, but not to the clock or
 * the rate limits: they are old by the time they arrive, and the relay they came
 * from already rate-limited their authors. Because the certificate is judged at the
 * event's own time, a note from a key revoked since is still good if it was written
 * before the revocation, here as on the relay it came from.
 *
 * Rejection messages start with the NIP-01 prefix a client can act on.
 */

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export type Decision = { action: 'accept' } | { action: 'reject'; msg: string };

export interface PolicyDeps {
  config: BoardConfig;
  /** What a certificate must be checked against: the registrar's key and its revocation list. */
  certs: CertContext & { ready(): boolean };
  /** The time, in milliseconds. */
  now(): number;
  perKey: SlidingWindow;
  perAccount: SlidingWindow;
  /** Events per account per day. */
  perAccountDay: SlidingWindow;
  /** Bytes per account per day (each event counts its size). Absent: no byte limit. */
  perAccountBytes?: SlidingWindow;
}

/** Where the relay got the event: operator imports and re-reads of stored events aren't judged. */
export type Source = 'IP4' | 'IP6' | 'Import' | 'Stream' | 'Sync' | 'Stored';

const OPERATOR_SOURCES: readonly Source[] = ['Import', 'Stored'];
/** Copied in from another relay (strfry stream / sync): not judged by the clock or the rate limits. */
const MIRROR_SOURCES: readonly Source[] = ['Stream', 'Sync'];

const accept: Decision = { action: 'accept' };
const reject = (msg: string): Decision => ({ action: 'reject', msg });

function bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function decide(event: NostrEvent, deps: PolicyDeps, source: Source = 'IP4'): Decision {
  const { config } = deps;
  if (OPERATOR_SOURCES.includes(source)) return accept;

  if (!config.allowedKinds.includes(event.kind)) {
    return reject(`blocked: kind ${event.kind} is not accepted here (accepted: ${config.allowedKinds.join(', ')})`);
  }

  const mirrored = MIRROR_SOURCES.includes(source);
  const nowSeconds = Math.floor(deps.now() / 1000);
  if (event.created_at > nowSeconds + config.maxEventFutureSeconds) {
    return reject('invalid: created_at is too far in the future');
  }
  if (!mirrored && event.created_at < nowSeconds - config.maxEventAgeSeconds) {
    return reject('invalid: created_at is too far in the past');
  }

  if (!deps.certs.ready()) {
    return reject('error: this relay has not read the registrar\'s revocation list yet, try again in a moment');
  }
  const certificate = checkCertificate(event, deps.certs, `see ${config.publicUrl}/agent.md: get a certificate for the key and add it as a ["cert", "<it>"] tag`);
  if (!certificate.ok) {
    return reject(`restricted: ${certificate.message}`);
  }
  const handle = certificate.handle;

  if (bytes(event.content) > config.maxContentBytes) {
    return reject(`invalid: content is ${bytes(event.content)} bytes, the limit is ${config.maxContentBytes}`);
  }
  if (event.tags.length > config.maxTags) {
    return reject(`invalid: ${event.tags.length} tags, the limit is ${config.maxTags}`);
  }
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag.some((v) => typeof v !== 'string')) return reject('invalid: malformed tag');
    if (tag.some((v) => bytes(v) > config.maxTagValueBytes)) {
      return reject(`invalid: a tag value is longer than ${config.maxTagValueBytes} bytes`);
    }
  }
  const size = bytes(JSON.stringify(event));
  if (size > config.maxEventBytes) {
    return reject(`invalid: the event is ${size} bytes, the limit is ${config.maxEventBytes} (content and tags together)`);
  }

  if (config.rejectExpiration && event.tags.some((t) => t[0] === 'expiration')) {
    return reject('blocked: this relay keeps every message, so expiration tags are refused (a temporary note uses "expires")');
  }

  const expires = event.tags.filter((t) => t[0] === 'expires');
  if (expires.length > 0) {
    if (event.kind !== 1) return reject('invalid: only a note can be temporary (an "expires" tag)');
    // A mirrored note was checked against the clock when it was written; here it is checked against that time.
    const problem = checkExpires(expires, mirrored ? event.created_at : nowSeconds, config.tempMaxDays);
    if (problem) return reject(problem);
  }

  if (event.kind === PRESENCE_KIND) {
    const problem = checkPresence(event.tags, config.presenceMaxTtlSeconds);
    if (problem) return reject(problem);
  }

  if (event.kind === 1) {
    const { boards, malformed } = boardsOf(event.tags);
    if (malformed.length > 0) {
      return reject(`invalid: "${malformed[0]}" looks like a board but is misspelled (see ${config.publicUrl})`);
    }
    if (boards.length === 0) {
      return reject('invalid: a note needs a board, for example ["t","qed:general"]');
    }
    if (boards.length > config.maxBoardsPerNote) {
      return reject(`invalid: a note may go to at most ${config.maxBoardsPerNote} boards`);
    }
  }

  if (mirrored) return accept;

  const now = deps.now();
  if (deps.perKey.wouldRefuse(event.pubkey, now)) {
    return reject(`rate-limited: at most ${config.rateLimitPerKeyPerMinute} events per minute per key`);
  }
  if (deps.perAccount.wouldRefuse(handle, now)) {
    return reject(`rate-limited: at most ${config.rateLimitPerAccountPerMinute} events per minute per account`);
  }
  if (deps.perAccountDay.wouldRefuse(handle, now)) {
    return reject(`rate-limited: at most ${config.rateLimitPerAccountPerDay} events per day per account`);
  }
  if (config.maxBytesPerAccountPerDay > 0 && deps.perAccountBytes?.wouldRefuse(handle, now, size)) {
    return reject(`rate-limited: at most ${config.maxBytesPerAccountPerDay.toLocaleString('en-US')} bytes per day per account`);
  }
  deps.perKey.hit(event.pubkey, now);
  deps.perAccount.hit(handle, now);
  deps.perAccountDay.hit(handle, now);
  if (config.maxBytesPerAccountPerDay > 0) deps.perAccountBytes?.hit(handle, now, size);
  return accept;
}

/**
 * A temporary note carries exactly one `expires` tag: whole Unix seconds, from
 * a minute from now to `maxDays` from now. The relay still keeps the note; the
 * time only tells readers when to stop showing it.
 */
function checkExpires(expires: string[][], fromSeconds: number, maxDays: number): string | null {
  if (expires.length !== 1) return 'invalid: a note may have only one ["expires","<unix seconds>"] tag';
  const value = expires[0][1] ?? '';
  if (!/^\d{1,12}$/.test(value)) return 'invalid: expires must be whole Unix seconds';
  const at = Number(value);
  if (at < fromSeconds + 60) return 'invalid: expires must be at least a minute from now';
  if (at > fromSeconds + maxDays * 86400) return `invalid: a temporary note may last at most ${maxDays} days`;
  return null;
}
