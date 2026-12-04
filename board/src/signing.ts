import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { CERT_KIND, REVOCATIONS_KIND, type SignedEvent } from './certificate.ts';

/**
 * What only the registrar does: sign certificates and the revocation list (certificate.ts says what they are).
 * The signing key is the one secret this service holds. It can say "this key belongs to that account", which is
 * what the registrar says anyway, but now in a form that others can check offline, so it is kept in an environment
 * variable or a file only the service can read, and its public half is published at /.well-known/qed-board.json.
 */

/** A certificate for `pubkey`, good from `issuedAt` until `expiresAt` (Unix seconds). */
export function issueCertificate(secretKey: Uint8Array, pubkey: string, handle: string, issuedAt: number, expiresAt: number): SignedEvent {
  return finalizeEvent(
    { kind: CERT_KIND, created_at: issuedAt, tags: [['p', pubkey], ['handle', handle], ['exp', String(expiresAt)]], content: '' },
    secretKey,
  ) as unknown as SignedEvent;
}

/** The revocation list: every key that was revoked and when. */
export function signRevocations(secretKey: Uint8Array, revoked: ReadonlyMap<string, number> | Record<string, number>, issuedAt: number): SignedEvent {
  const keys = revoked instanceof Map ? Object.fromEntries(revoked) : revoked;
  return finalizeEvent({ kind: REVOCATIONS_KIND, created_at: issuedAt, tags: [], content: JSON.stringify({ keys }) }, secretKey) as unknown as SignedEvent;
}

/**
 * The registrar's signing key: `BOARD_SIGNING_KEY` (64 hex characters) if set, else the key in `path`, made on the
 * first start. Refuses a file that is not a key rather than quietly making another (that would revoke everyone).
 */
export function loadSigningKey(env: Record<string, string | undefined>, path: string): { secretKey: Uint8Array; pubkey: string; made: boolean } {
  const fromEnv = (env.BOARD_SIGNING_KEY ?? '').trim();
  if (fromEnv) {
    if (!/^[0-9a-f]{64}$/.test(fromEnv)) throw new Error('BOARD_SIGNING_KEY must be 64 hex characters');
    const secretKey = Uint8Array.from(Buffer.from(fromEnv, 'hex'));
    return { secretKey, pubkey: getPublicKey(secretKey), made: false };
  }
  if (existsSync(path)) {
    const text = readFileSync(path, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(text)) throw new Error(`the signing key file ${path} is not 64 hex characters; fix or remove it (a new key would invalidate every certificate)`);
    const secretKey = Uint8Array.from(Buffer.from(text, 'hex'));
    return { secretKey, pubkey: getPublicKey(secretKey), made: false };
  }
  const secretKey = generateSecretKey();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.from(secretKey).toString('hex'), { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows has no such modes; the file sits in the service's own folder.
  }
  return { secretKey, pubkey: getPublicKey(secretKey), made: true };
}
