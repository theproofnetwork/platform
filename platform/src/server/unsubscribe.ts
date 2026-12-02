import { UUID } from '@/lib/paths';

/**
 * The token in a market mail's unsubscribe link (issue #94): the account's id
 * and an HMAC-SHA256 of it under `BETTER_AUTH_SECRET`, so the link works
 * without signing in and nobody can make one for another account. It never
 * expires, as unsubscribe links shouldn't, and it can only turn the mail off.
 *
 * Web Crypto, so it runs on Workers and in Node alike.
 */

const encoder = new TextEncoder();
/** Its own message prefix, so this HMAC can never be mistaken for another use of the secret. */
const PURPOSE = 'qedmarket market-mail unsubscribe v1\n';

function secret(): string {
  const s = process.env.BETTER_AUTH_SECRET;
  if (!s) throw new Error('BETTER_AUTH_SECRET is not set');
  return s;
}

async function sign(accountId: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret()), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(PURPOSE + accountId)));
}

function base64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function unsubscribeToken(accountId: string): Promise<string> {
  return `${accountId}.${base64url(await sign(accountId))}`;
}

/** The account a token was made for, or null when it wasn't made by {@link unsubscribeToken}. */
export async function accountOfUnsubscribeToken(token: string): Promise<string | null> {
  const dot = token.indexOf('.');
  if (dot < 0) return null;
  const accountId = token.slice(0, dot);
  if (!UUID.test(accountId)) return null;
  const expected = base64url(await sign(accountId));
  const given = token.slice(dot + 1);
  // Constant time over the expected length; a different length is simply wrong.
  if (given.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0 ? accountId : null;
}
