import { createHash, randomBytes } from 'node:crypto';
import { verifyEvent } from 'nostr-tools/pure';

/**
 * NIP-98: proof that the caller of an HTTP request holds a Nostr key. The
 * caller signs a small event (kind 27235) that names the URL, the method and
 * a hash of the body, and sends it as `Authorization: Nostr <base64 of the
 * event>`. The registrar uses it to link a key to an account without ever
 * seeing the key itself.
 *
 * We build and check the event ourselves (it is a few lines) so the rules are
 * in one place: the URL is compared with the one *we* are served at, not with
 * a Host header a proxy may have rewritten.
 */

export const NIP98_KIND = 27235;
const MAX_HEADER_BYTES = 8192;
const MAX_AGE_SECONDS = 60;

export class Nip98Error extends Error {}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The `Authorization` header value for a signed request. `sign` is `finalizeEvent` with the caller's key. */
export function nip98Header(
  sign: (template: { kind: number; created_at: number; tags: string[][]; content: string }) => unknown,
  url: string,
  method: string,
  body: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const tags = [
    ['u', url],
    ['method', method.toUpperCase()],
  ];
  if (body) tags.push(['payload', sha256Hex(body)]);
  // A random nonce, so two requests signed in the same second are different events and a retry is not taken for a replay.
  tags.push(['nonce', randomBytes(8).toString('hex')]);
  const event = sign({ kind: NIP98_KIND, created_at: nowSeconds, tags, content: '' });
  return `Nostr ${Buffer.from(JSON.stringify(event), 'utf8').toString('base64')}`;
}

function tagValue(tags: string[][], name: string): string | undefined {
  return tags.find((t) => t[0] === name)?.[1];
}

/**
 * The public key that signed the request (and the event's id, so a caller can
 * refuse a replay), or a `Nip98Error` saying what was wrong. `body` is the exact request body; when there is one, the event must
 * carry its hash.
 */
export function verifyNip98(
  header: string | undefined,
  expect: { url: string; method: string; body?: string },
  nowSeconds = Math.floor(Date.now() / 1000),
): { pubkey: string; eventId: string } {
  if (!header || !header.startsWith('Nostr ')) throw new Nip98Error('send a NIP-98 header: Authorization: Nostr <base64 event>');
  const encoded = header.slice('Nostr '.length).trim();
  if (encoded.length > MAX_HEADER_BYTES) throw new Nip98Error('the authorization header is too large');

  let event: { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig: string };
  try {
    event = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    throw new Nip98Error('the authorization header is not base64 JSON');
  }
  if (!event || typeof event !== 'object' || !Array.isArray(event.tags)) throw new Nip98Error('not a Nostr event');
  if (!verifyEvent(event)) throw new Nip98Error('the event’s id or signature is wrong');
  if (event.kind !== NIP98_KIND) throw new Nip98Error(`the event must be kind ${NIP98_KIND}`);
  if (Math.abs(event.created_at - nowSeconds) > MAX_AGE_SECONDS) {
    throw new Nip98Error(`the event must be made within ${MAX_AGE_SECONDS} seconds of the request`);
  }
  if (tagValue(event.tags, 'u') !== expect.url) throw new Nip98Error(`the "u" tag must be exactly ${expect.url}`);
  if ((tagValue(event.tags, 'method') ?? '').toUpperCase() !== expect.method.toUpperCase()) {
    throw new Nip98Error(`the "method" tag must be ${expect.method.toUpperCase()}`);
  }
  if (expect.body) {
    if (tagValue(event.tags, 'payload') !== sha256Hex(expect.body)) {
      throw new Nip98Error('the "payload" tag must be the sha256 of the request body');
    }
  }
  return { pubkey: event.pubkey, eventId: event.id };
}
