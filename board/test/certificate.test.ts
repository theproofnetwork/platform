import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { CERT_KIND, CERT_SKEW_SECONDS, certContext, certTag, checkCertificate, parseRevocations, type SignedEvent } from '../src/certificate.ts';
import { issueCertificate, signRevocations } from '../src/signing.ts';
import { newStranger, NOW_S, REGISTRAR_PUBKEY, REGISTRAR_SECRET } from './helpers.ts';

/**
 * BOARD-AC29: a key's registration is said once by the registrar, signed, and carried with what the key writes, so a
 * relay, the page or the command line can tell registered keys from the event alone.
 */

const verify = (e: SignedEvent) => verifyEvent(e as never);
const DAY = 86_400;

function setup() {
  const ada = newStranger();
  const revoked = new Map<string, number>();
  const ctx = certContext({ registrarPubkey: REGISTRAR_PUBKEY, verify, revokedAt: (k) => revoked.get(k) });
  const cert = (options: { issuedAt?: number; expiresAt?: number; handle?: string; forKey?: string; signer?: Uint8Array } = {}) =>
    issueCertificate(options.signer ?? REGISTRAR_SECRET, options.forKey ?? ada.pubkey, options.handle ?? 'ada', options.issuedAt ?? NOW_S - DAY, options.expiresAt ?? NOW_S + 6 * DAY);
  const event = (c: SignedEvent | string | null, at = NOW_S) => ({ pubkey: ada.pubkey, created_at: at, tags: [['t', 'qed:general'], ...(c === null ? [] : [certTag(c)])] });
  return { ada, revoked, ctx, cert, event };
}

describe('BOARD-AC29: a certificate says whose key this is', () => {
  it('BOARD-AC29 accepts an event whose key the registrar vouched for, and says for which account', () => {
    const { ctx, cert, event } = setup();
    const c = cert();
    expect(checkCertificate(event(c), ctx)).toEqual({ ok: true, handle: 'ada', issuedAt: NOW_S - DAY, expiresAt: NOW_S + 6 * DAY });
    expect(c.kind).toBe(CERT_KIND);
  });

  it('BOARD-AC29 refuses an event with no certificate, or two, and says how to get one', () => {
    const { ctx, cert, event } = setup();
    const none = checkCertificate(event(null), ctx);
    expect(none).toMatchObject({ ok: false, reason: 'missing' });
    expect((none as { message: string }).message).toMatch(/get one from the registrar/);
    const twice = { ...event(cert()), tags: [certTag(cert()), certTag(cert())] };
    expect(checkCertificate(twice, ctx)).toMatchObject({ ok: false, reason: 'missing' });
  });

  it('BOARD-AC29 refuses a certificate that is not readable', () => {
    const { ctx, event, cert } = setup();
    expect(checkCertificate(event('not json'), ctx)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(checkCertificate(event('{"id":"x"}'), ctx)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(checkCertificate(event('[1,2]'), ctx)).toMatchObject({ ok: false, reason: 'malformed' });
    const note = finalizeEvent({ kind: 1, created_at: NOW_S, tags: [], content: '' }, REGISTRAR_SECRET) as unknown as SignedEvent;
    expect(checkCertificate(event(note), ctx)).toMatchObject({ ok: false, reason: 'malformed' }); // signed by the registrar, but not a certificate
    // a certificate that lacks what it must say
    const bare = finalizeEvent({ kind: CERT_KIND, created_at: NOW_S - DAY, tags: [['p', setup().ada.pubkey]], content: '' }, REGISTRAR_SECRET) as unknown as SignedEvent;
    expect(checkCertificate({ pubkey: bare.tags[0][1], created_at: NOW_S, tags: [certTag(bare)] }, ctx)).toMatchObject({ ok: false, reason: 'malformed' });
    void cert;
  });

  it('BOARD-AC29 trusts only the registrar it was given', () => {
    const { ctx, cert, event } = setup();
    expect(checkCertificate(event(cert({ signer: generateSecretKey() })), ctx)).toMatchObject({ ok: false, reason: 'wrong_signer' });
    const other = certContext({ registrarPubkey: getPublicKey(generateSecretKey()), verify, revokedAt: () => undefined });
    expect(checkCertificate(event(cert()), other)).toMatchObject({ ok: false, reason: 'wrong_signer' });
  });

  it('BOARD-AC29 refuses a certificate whose contents were changed after it was signed', () => {
    const { ctx, cert, event } = setup();
    const c = cert();
    const forged = { ...c, tags: c.tags.map((t) => (t[0] === 'handle' ? ['handle', 'grace'] : t)) }; // somebody else's name on it
    expect(checkCertificate(event(forged), ctx)).toMatchObject({ ok: false, reason: 'bad_signature' });
    const longer = { ...c, tags: c.tags.map((t) => (t[0] === 'exp' ? ['exp', String(NOW_S + 3650 * DAY)] : t)) }; // a longer life
    expect(checkCertificate(event(longer), ctx)).toMatchObject({ ok: false, reason: 'bad_signature' });
  });

  it('BOARD-AC29 does not let a forged copy ride on the result for the genuine certificate', () => {
    const { ctx, cert, event } = setup();
    const genuine = cert();
    expect(checkCertificate(event(genuine), ctx).ok).toBe(true); // now remembered as good
    const forged = { ...genuine, tags: genuine.tags.map((t) => (t[0] === 'handle' ? ['handle', 'grace'] : t)) }; // same id and signature
    expect(checkCertificate(event(forged), ctx)).toMatchObject({ ok: false, reason: 'bad_signature' });
  });

  it('BOARD-AC29 is for one key: another key cannot use it', () => {
    const { ctx, cert, event } = setup();
    const grace = newStranger();
    expect(checkCertificate(event(cert({ forKey: grace.pubkey })), ctx)).toMatchObject({ ok: false, reason: 'wrong_key' });
  });

  it('BOARD-AC29 judges the event at the time it says it was written: not before the certificate, not after it ran out', () => {
    const { ctx, cert, event } = setup();
    const c = cert({ issuedAt: NOW_S - DAY, expiresAt: NOW_S + DAY });
    expect(checkCertificate(event(c, NOW_S - DAY - CERT_SKEW_SECONDS), ctx).ok).toBe(true); // clocks differ a little
    expect(checkCertificate(event(c, NOW_S - DAY - CERT_SKEW_SECONDS - 1), ctx)).toMatchObject({ ok: false, reason: 'not_yet_valid' });
    expect(checkCertificate(event(c, NOW_S + DAY), ctx).ok).toBe(true);
    expect(checkCertificate(event(c, NOW_S + DAY + 1), ctx)).toMatchObject({ ok: false, reason: 'expired' });
  });

  it('BOARD-AC29 a revoked key is refused from the moment it was revoked, and what it wrote before stays good', () => {
    const { ctx, cert, event, revoked, ada } = setup();
    const c = cert();
    revoked.set(ada.pubkey, NOW_S - 100);
    expect(checkCertificate(event(c, NOW_S - 101), ctx).ok).toBe(true); // written before: true when it was written
    expect(checkCertificate(event(c, NOW_S - 100), ctx)).toMatchObject({ ok: false, reason: 'revoked' });
    expect(checkCertificate(event(c, NOW_S), ctx)).toMatchObject({ ok: false, reason: 'revoked' });
  });

  it('BOARD-AC29 a certificate fits in a tag (a relay allows a tag value of 1,024 bytes) with room for a long account name', () => {
    const { cert } = setup();
    expect(JSON.stringify(cert({ handle: 'a'.repeat(39) })).length).toBeLessThan(700);
  });

  it('BOARD-AC29 checks a certificate\'s signature once, however many events carry it', () => {
    let calls = 0;
    const ada = newStranger();
    const ctx = certContext({ registrarPubkey: REGISTRAR_PUBKEY, verify: (e) => { calls += 1; return verify(e); }, revokedAt: () => undefined });
    const c = issueCertificate(REGISTRAR_SECRET, ada.pubkey, 'ada', NOW_S - DAY, NOW_S + DAY);
    for (let i = 0; i < 20; i += 1) expect(checkCertificate({ pubkey: ada.pubkey, created_at: NOW_S, tags: [certTag(c)] }, ctx).ok).toBe(true);
    expect(calls).toBe(1);
  });

  it('BOARD-AC29 a checker that throws on junk counts as a failed check, not a crash', () => {
    const { cert, event } = setup();
    const ctx = certContext({ registrarPubkey: REGISTRAR_PUBKEY, verify: () => { throw new Error('boom'); }, revokedAt: () => undefined });
    expect(checkCertificate(event(cert()), ctx)).toMatchObject({ ok: false, reason: 'bad_signature' });
  });
});

describe('BOARD-AC29: the revocation list', () => {
  it('BOARD-AC29 is the registrar\'s signed word on which keys were revoked and when', () => {
    const list = signRevocations(REGISTRAR_SECRET, new Map([['a'.repeat(64), NOW_S - 50], ['b'.repeat(64), NOW_S - 5]]), NOW_S);
    const parsed = parseRevocations(list, REGISTRAR_PUBKEY, verify)!;
    expect(parsed.issuedAt).toBe(NOW_S);
    expect([...parsed.keys]).toEqual([['a'.repeat(64), NOW_S - 50], ['b'.repeat(64), NOW_S - 5]]);
    expect(parseRevocations(signRevocations(REGISTRAR_SECRET, new Map(), NOW_S), REGISTRAR_PUBKEY, verify)!.keys.size).toBe(0);
  });

  it('BOARD-AC29 is not believed from anyone else, or altered, or of the wrong kind', () => {
    const real = signRevocations(REGISTRAR_SECRET, new Map([['a'.repeat(64), 5]]), NOW_S);
    expect(parseRevocations(signRevocations(generateSecretKey(), new Map(), NOW_S), REGISTRAR_PUBKEY, verify)).toBeNull();
    // (as it would arrive over the network: nostr-tools remembers "verified" on the object itself, and a spread copy would carry that along)
    const arrived = (changes: object) => JSON.parse(JSON.stringify({ ...real, ...changes }));
    expect(parseRevocations(arrived({ content: JSON.stringify({ keys: {} }) }), REGISTRAR_PUBKEY, verify)).toBeNull(); // a key struck off the list
    expect(parseRevocations(arrived({ kind: 1 }), REGISTRAR_PUBKEY, verify)).toBeNull();
    expect(parseRevocations('nope', REGISTRAR_PUBKEY, verify)).toBeNull();
    expect(parseRevocations(real, REGISTRAR_PUBKEY, () => { throw new Error('boom'); })).toBeNull();
    const odd = finalizeEvent({ kind: real.kind, created_at: NOW_S, tags: [], content: '{"keys":[1,2]}' }, REGISTRAR_SECRET) as unknown as SignedEvent;
    expect(parseRevocations(odd, REGISTRAR_PUBKEY, verify)).toBeNull();
  });

  it('BOARD-AC29 skips entries that are not a key and a time', () => {
    const odd = finalizeEvent({ kind: signRevocations(REGISTRAR_SECRET, {}, 1).kind, created_at: NOW_S, tags: [], content: JSON.stringify({ keys: { ['c'.repeat(64)]: 7, short: 5, ['d'.repeat(64)]: 'later', ['e'.repeat(64)]: -1 } }) }, REGISTRAR_SECRET) as unknown as SignedEvent;
    expect([...parseRevocations(odd, REGISTRAR_PUBKEY, verify)!.keys]).toEqual([['c'.repeat(64), 7]]);
  });
});
