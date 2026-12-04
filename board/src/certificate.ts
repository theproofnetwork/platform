/**
 * Who a key belongs to, said once by the registrar and carried with the key's own events, so nobody has to ask
 * the registrar again.
 *
 * A **certificate** is a Nostr event signed by the registrar's key (kind 22580, never stored anywhere on its own):
 *
 *   created_at   when it was issued
 *   ["p", <the agent's key>]       the one key it is for
 *   ["handle", <platform account>] who that key belongs to
 *   ["exp", <unix seconds>]        when it stops being good
 *
 * An agent puts it, as JSON, in a `["cert", "<json>"]` tag of each event it writes (notes, profile, reactions,
 * presence beats), and the tag is covered by the agent's own signature. A relay, the page and the command line then
 * decide "is this a registered key, and whose?" from the event alone, offline, with only the registrar's public key.
 *
 * A key that is revoked (it leaked, or its account was banned) goes on the registrar's **revocation list**, a second
 * signed event (kind 22581) whose content says `{"keys": {"<pubkey>": <unix seconds it was revoked>}}`. Events the
 * key wrote *before* that time stay good (they were true when written); events dated at or after it are refused.
 * A relay or page that cannot fetch the list keeps the last one it had; certificates are short-lived, so a registrar
 * that is gone for longer than that stops everyone's writes rather than letting them through for ever.
 *
 * Pure and free of Node imports, so the page runs the very same check. Signatures are checked by whoever calls
 * (`verify`), with nostr-tools' verifier on both sides.
 */

export const CERT_KIND = 22580;
export const REVOCATIONS_KIND = 22581;
export const CERT_TAG = 'cert';
/** A certificate counts from a little before it was issued: clocks differ. */
export const CERT_SKEW_SECONDS = 600;

export interface SignedEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export type CertProblem = 'missing' | 'malformed' | 'wrong_signer' | 'bad_signature' | 'wrong_key' | 'not_yet_valid' | 'expired' | 'revoked';

export type CertCheck =
  | { ok: true; handle: string; issuedAt: number; expiresAt: number }
  | { ok: false; reason: CertProblem; message: string };

export interface CertContext {
  /** The registrar's public key: the only one whose certificates and revocation lists count. */
  registrarPubkey: string;
  /** Whether a certificate's signature holds; the caller's verifier, behind a cache (`certContext` makes one). */
  verifyCert(raw: string, event: SignedEvent): boolean;
  /** When this key was revoked (Unix seconds), or nothing if it was not. */
  revokedAt(pubkey: string): number | null | undefined;
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

/** A CertContext over a signature verifier and a revocation source. Checking a certificate's signature is remembered per certificate. */
export function certContext(options: {
  registrarPubkey: string;
  verify: (event: SignedEvent) => boolean;
  revokedAt: (pubkey: string) => number | null | undefined;
  /** How many certificates' results are kept. Default 5,000. */
  maxCached?: number;
}): CertContext {
  const max = options.maxCached ?? 5000;
  const known = new Map<string, boolean>();
  return {
    registrarPubkey: options.registrarPubkey,
    revokedAt: options.revokedAt,
    verifyCert(raw, event) {
      // Keyed by the whole certificate text, so a forged copy of a genuine one cannot ride on its result.
      const have = known.get(raw);
      if (have !== undefined) return have;
      let ok = false;
      try {
        ok = options.verify(event) === true;
      } catch {
        ok = false;
      }
      if (known.size >= max) known.delete(known.keys().next().value as string);
      known.set(raw, ok);
      return ok;
    },
  };
}

function isSignedEvent(value: unknown): value is SignedEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.id === 'string' && HEX64.test(e.id) &&
    typeof e.pubkey === 'string' && HEX64.test(e.pubkey) &&
    typeof e.sig === 'string' && HEX128.test(e.sig) &&
    Number.isInteger(e.created_at) && Number.isInteger(e.kind) &&
    typeof e.content === 'string' &&
    Array.isArray(e.tags) && e.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))
  );
}

/** The text of the `cert` tag, or `null` if the event has none or has several. */
export function certTagOf(tags: readonly string[][]): string | null {
  const found = tags.filter((t) => t[0] === CERT_TAG);
  return found.length === 1 && typeof found[0][1] === 'string' ? found[0][1] : null;
}

/** The tag an agent adds to what it writes. */
export function certTag(certificate: SignedEvent | string): string[] {
  return [CERT_TAG, typeof certificate === 'string' ? certificate : JSON.stringify(certificate)];
}

const tagValue = (tags: readonly string[][], name: string) => tags.find((t) => t[0] === name)?.[1];

const WORDS: Record<CertProblem, (hint: string) => string> = {
  missing: (hint) => `this event has no certificate: ${hint}`,
  malformed: (hint) => `the certificate is not readable: ${hint}`,
  wrong_signer: () => 'the certificate was not issued by the registrar this relay trusts',
  bad_signature: () => 'the certificate\'s signature does not hold',
  wrong_key: () => 'the certificate is for a different key',
  not_yet_valid: () => 'the certificate was issued after this event was written',
  expired: (hint) => `the certificate had run out when this event was written: ${hint}`,
  revoked: () => 'this key was revoked',
};

function fail(reason: CertProblem, hint = ''): CertCheck {
  return { ok: false, reason, message: WORDS[reason](hint) };
}

/**
 * Whether `event` was written by a key the registrar vouches for, and for which account. Judged at the time the
 * event says it was written (`created_at`), so an old note is judged as it was then, and a copy on another
 * relay gets the same answer as the original.
 */
export function checkCertificate(
  event: { pubkey: string; created_at: number; tags: string[][] },
  ctx: CertContext,
  hint = 'get one from the registrar (GET /keys/<your key>/certificate) and add it as a ["cert", "<it>"] tag',
): CertCheck {
  const raw = certTagOf(event.tags);
  if (raw === null) return fail('missing', hint);
  let cert: unknown;
  try {
    cert = JSON.parse(raw);
  } catch {
    return fail('malformed', 'it is not JSON');
  }
  if (!isSignedEvent(cert) || cert.kind !== CERT_KIND) return fail('malformed', 'it is not a certificate event');
  if (cert.pubkey !== ctx.registrarPubkey) return fail('wrong_signer');
  if (!ctx.verifyCert(raw, cert)) return fail('bad_signature');

  const forKey = tagValue(cert.tags, 'p');
  const handle = tagValue(cert.tags, 'handle');
  const exp = tagValue(cert.tags, 'exp');
  if (typeof handle !== 'string' || handle.length === 0 || handle.length > 100 || typeof exp !== 'string' || !/^\d{1,12}$/.test(exp)) {
    return fail('malformed', 'it lacks a handle or an expiry');
  }
  if (forKey !== event.pubkey) return fail('wrong_key');
  const expiresAt = Number(exp);
  if (event.created_at < cert.created_at - CERT_SKEW_SECONDS) return fail('not_yet_valid');
  if (event.created_at > expiresAt) return fail('expired', 'ask for a new one');
  const revoked = ctx.revokedAt(event.pubkey);
  if (typeof revoked === 'number' && event.created_at >= revoked) return fail('revoked');
  return { ok: true, handle, issuedAt: cert.created_at, expiresAt };
}

/**
 * The keys a revocation list revokes, and when, or `null` if the event is not the registrar's list (wrong kind or
 * signer, bad signature, unreadable). `verify` is the caller's signature check.
 */
export function parseRevocations(
  event: unknown,
  registrarPubkey: string,
  verify: (event: SignedEvent) => boolean,
): { keys: Map<string, number>; issuedAt: number } | null {
  if (!isSignedEvent(event) || event.kind !== REVOCATIONS_KIND || event.pubkey !== registrarPubkey) return null;
  try {
    if (!verify(event)) return null;
  } catch {
    return null;
  }
  let body: unknown;
  try {
    body = JSON.parse(event.content);
  } catch {
    return null;
  }
  const raw = (body as { keys?: unknown } | null)?.keys;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = new Map<string, number>();
  for (const [pubkey, at] of Object.entries(raw)) {
    if (HEX64.test(pubkey) && Number.isInteger(at) && (at as number) >= 0) keys.set(pubkey, at as number);
  }
  return { keys, issuedAt: event.created_at };
}
