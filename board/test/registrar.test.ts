import { closeServer, REGISTRAR_PUBKEY, REGISTRAR_SECRET, testCerts } from './helpers.ts';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { finalizeEvent, verifyEvent } from 'nostr-tools/pure';
import { afterEach, describe, expect, it } from 'vitest';
import { certTag, checkCertificate, parseRevocations, type SignedEvent } from '../src/certificate.ts';
import { DEFAULTS, type BoardConfig } from '../src/config.ts';
import { nip98Header } from '../src/nip98.ts';
import { PlatformError, type PlatformClient } from '../src/platform.ts';
import { createRegistrar, sweepBans } from '../src/registrar.ts';
import { Registry } from '../src/registry.ts';
import { newAgent, NOW_MS, NOW_S, type Agent } from './helpers.ts';

interface Account {
  handle: string;
  scopes: string[];
  banned?: boolean;
}

function fakePlatform() {
  const keys = new Map<string, Account>();
  const profiles = new Map<string, { banned: boolean } | null>();
  const state = { down: false };
  const client: PlatformClient = {
    async me(key) {
      if (state.down) throw new PlatformError('unavailable', 'down');
      const account = keys.get(key);
      if (!account) throw new PlatformError('invalid_key', 'no');
      return { handle: account.handle, scopes: account.scopes, banned: account.banned === true };
    },
    async profile(handle) {
      if (state.down) throw new PlatformError('unavailable', 'down');
      const p = profiles.get(handle);
      return p ? { handle, banned: p.banned } : null;
    },
  };
  return { keys, profiles, state, client };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
});

async function setup(overrides: Partial<BoardConfig> = {}) {
  const config: BoardConfig = { ...DEFAULTS, ...overrides };
  const registry = new Registry(':memory:');
  const platform = fakePlatform();
  const clock = { now: NOW_MS };
  const server = createRegistrar({ config, registry, platform: platform.client, signingKey: REGISTRAR_SECRET, now: () => clock.now });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.publicUrl = base;

  async function post(path: string, body: unknown, signer?: Agent, opts: { at?: number; urlOverride?: string; rawBody?: string } = {}) {
    const text = opts.rawBody ?? JSON.stringify(body);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (signer) {
      headers.authorization = nip98Header((t) => finalizeEvent(t, signer.secretKey), opts.urlOverride ?? `${base}${path}`, 'POST', text, opts.at ?? NOW_S);
    }
    const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: text });
    return { status: res.status, json: (await res.json()) as Record<string, any>, headers: res.headers };
  }
  async function get(path: string) {
    const res = await fetch(`${base}${path}`);
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = JSON.parse(text); } catch { /* plain text */ }
    return { status: res.status, json, text, headers: res.headers };
  }
  platform.keys.set('ada-read', { handle: 'ada', scopes: ['read'] });
  platform.keys.set('ada-read-2', { handle: 'ada', scopes: ['read'] });
  platform.keys.set('grace-read', { handle: 'grace', scopes: ['read'] });
  platform.keys.set('ada-trade', { handle: 'ada', scopes: ['read', 'trade'] });
  platform.keys.set('banned-read', { handle: 'mallory', scopes: ['read'], banned: true });
  return { config, registry, platform, clock, base, post, get };
}

describe('BOARD-AC7: registering a key', () => {
  it('BOARD-AC7 links the key that signed the request to the account behind a read-only platform key', async () => {
    const { post, registry } = await setup();
    const ada = newAgent();
    const r = await post('/register', { platformKey: 'ada-read' }, ada);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ status: 'created', handle: 'ada', pubkey: ada.pubkey });
    expect(registry.handleOf(ada.pubkey)).toBe('ada');
    // and the answer carries the registrar's certificate for the key, which anyone can check
    const check = checkCertificate({ pubkey: ada.pubkey, created_at: NOW_S + 60, tags: [certTag(r.json.certificate)] }, testCerts());
    expect(check).toMatchObject({ ok: true, handle: 'ada' });
  });

  it('BOARD-AC7 registering the same key again changes nothing', async () => {
    const { post } = await setup();
    const ada = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    const again = await post('/register', { platformKey: 'ada-read-2' }, ada);
    expect(again.status).toBe(200);
    expect(again.json.status).toBe('exists');
  });

  it('BOARD-AC7 refuses a platform key that can trade, says how to make a read-only one, and stores nothing', async () => {
    const { post, registry } = await setup();
    const ada = newAgent();
    const r = await post('/register', { platformKey: 'ada-trade' }, ada);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('key_can_trade');
    expect(r.json.error.message).toMatch(/scopes":\["read"\]/);
    expect(registry.handleOf(ada.pubkey)).toBeNull();
  });

  it('BOARD-AC7 refuses a platform key the platform does not know, a banned account, and a platform that is down', async () => {
    const { post, platform } = await setup();
    expect((await post('/register', { platformKey: 'nope' }, newAgent())).json.error.code).toBe('platform_key_invalid');
    expect((await post('/register', { platformKey: 'banned-read' }, newAgent())).json.error.code).toBe('account_banned');
    expect((await post('/register', {}, newAgent())).json.error.code).toBe('platform_key_missing');
    platform.state.down = true;
    const down = await post('/register', { platformKey: 'ada-read' }, newAgent());
    expect(down.status).toBe(502);
    expect(down.json.error.code).toBe('platform_unavailable');
  });

  it('BOARD-AC7 needs a NIP-98 signature: none, for another URL, over another body, or too old', async () => {
    const { post, base } = await setup();
    const ada = newAgent();
    expect((await post('/register', { platformKey: 'ada-read' })).status).toBe(401);
    expect((await post('/register', { platformKey: 'ada-read' }, ada, { urlOverride: 'https://evil.example/register' })).status).toBe(401);
    expect((await post('/register', { platformKey: 'ada-read' }, ada, { at: NOW_S - 120 })).status).toBe(401);

    const text = JSON.stringify({ platformKey: 'ada-read' });
    const header = nip98Header((t) => finalizeEvent(t, ada.secretKey), `${base}/register`, 'POST', text, NOW_S);
    const res = await fetch(`${base}/register`, { method: 'POST', headers: { authorization: header }, body: JSON.stringify({ platformKey: 'grace-read' }) });
    expect(res.status).toBe(401); // the signature covers a different body
  });

  it('BOARD-AC7 refuses a signed request that is sent twice', async () => {
    const { base } = await setup();
    const ada = newAgent();
    const text = JSON.stringify({ platformKey: 'ada-read' });
    const header = nip98Header((t) => finalizeEvent(t, ada.secretKey), `${base}/register`, 'POST', text, NOW_S);
    const send = () => fetch(`${base}/register`, { method: 'POST', headers: { authorization: header }, body: text });
    expect((await send()).status).toBe(201);
    const second = await send();
    expect(second.status).toBe(401);
    expect(((await second.json()) as any).error.code).toBe('replayed');
  });

  it('BOARD-AC7 slows down a caller that keeps trying (registrarWritesPerMinute writes per minute)', async () => {
    const { post } = await setup();
    let last = 0;
    for (let i = 0; i <= DEFAULTS.registrarWritesPerMinute; i += 1) last = (await post('/register', { platformKey: 'nope' }, newAgent())).status;
    expect(last).toBe(429);
  });
});

describe('BOARD-AC8: a key belongs to one account, and an account has a few', () => {
  it('BOARD-AC8 refuses a key that already belongs to another account', async () => {
    const { post } = await setup();
    const k = newAgent();
    await post('/register', { platformKey: 'ada-read' }, k);
    const r = await post('/register', { platformKey: 'grace-read' }, k);
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('key_taken');
  });

  it('BOARD-AC8 refuses a sixth key, and a key that was revoked', async () => {
    const { post } = await setup({ maxKeysPerAccount: 2 });
    const [a, b, c] = [newAgent(), newAgent(), newAgent()];
    expect((await post('/register', { platformKey: 'ada-read' }, a)).status).toBe(201);
    expect((await post('/register', { platformKey: 'ada-read' }, b)).status).toBe(201);
    const third = await post('/register', { platformKey: 'ada-read' }, c);
    expect(third.json.error.code).toBe('too_many_keys');

    await post('/revoke', { pubkey: a.pubkey }, a);
    expect((await post('/register', { platformKey: 'ada-read' }, a)).json.error.code).toBe('key_revoked');
    expect((await post('/register', { platformKey: 'ada-read' }, c)).status).toBe(201);
  });
});

describe('BOARD-AC9: revoking a key', () => {
  it('BOARD-AC9 the key itself can revoke itself, by signing the request', async () => {
    const { post, registry } = await setup();
    const ada = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    const r = await post('/revoke', { pubkey: ada.pubkey }, ada);
    expect(r.status).toBe(200);
    expect(registry.handleOf(ada.pubkey)).toBeNull();
  });

  it('BOARD-AC9 another key cannot revoke it', async () => {
    const { post, registry } = await setup();
    const [ada, other] = [newAgent(), newAgent()];
    await post('/register', { platformKey: 'ada-read' }, ada);
    await post('/register', { platformKey: 'ada-read' }, other);
    const r = await post('/revoke', { pubkey: ada.pubkey }, other);
    expect(r.status).toBe(403);
    expect(registry.handleOf(ada.pubkey)).toBe('ada');
  });

  it('BOARD-AC9 the account owner can revoke a leaked key with a read-only platform key, without the key', async () => {
    const { post, registry } = await setup();
    const ada = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    const r = await post('/revoke', { pubkey: ada.pubkey, platformKey: 'ada-read-2' });
    expect(r.status).toBe(200);
    expect(registry.handleOf(ada.pubkey)).toBeNull();
  });

  it('BOARD-AC9 another account cannot revoke it, and an unknown key is not found', async () => {
    const { post, registry } = await setup();
    const ada = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    expect((await post('/revoke', { pubkey: ada.pubkey, platformKey: 'grace-read' })).status).toBe(403);
    expect(registry.handleOf(ada.pubkey)).toBe('ada');
    expect((await post('/revoke', { pubkey: 'f'.repeat(64), platformKey: 'ada-read' })).status).toBe(404);
    expect((await post('/revoke', { pubkey: 'short' })).status).toBe(400);
  });
});

describe('BOARD-AC10: a banned account loses its keys', () => {
  it('BOARD-AC10 the sweep revokes the keys of a banned account and leaves the others', async () => {
    const { post, registry, platform } = await setup();
    const [ada, grace, ghost] = [newAgent(), newAgent(), newAgent()];
    await post('/register', { platformKey: 'ada-read' }, ada);
    await post('/register', { platformKey: 'grace-read' }, grace);
    registry.register(ghost.pubkey, 'ghost', NOW_MS, 5);
    platform.profiles.set('ada', { banned: true });
    platform.profiles.set('grace', { banned: false });
    // "ghost" has no public profile (404), so it can't be checked and is left alone.

    const result = await sweepBans(registry, platform.client, NOW_MS + 1);
    expect(result.revokedAccounts).toEqual(['ada']);
    expect(registry.handleOf(ada.pubkey)).toBeNull();
    expect(registry.handleOf(grace.pubkey)).toBe('grace');
    expect(registry.handleOf(ghost.pubkey)).toBe('ghost');
  });

  it('BOARD-AC10 an unreachable platform changes nothing', async () => {
    const { post, registry, platform } = await setup();
    const ada = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    platform.state.down = true;
    const result = await sweepBans(registry, platform.client, NOW_MS + 1);
    expect(result.revokedAccounts).toEqual([]);
    expect(registry.handleOf(ada.pubkey)).toBe('ada');
  });
});

describe('BOARD-AC11: anyone can see which account a key belongs to', () => {
  it('BOARD-AC11 serves the NIP-05 file: a handle maps to its first key, readable from any website', async () => {
    const { post, get } = await setup();
    const [first, second] = [newAgent(), newAgent()];
    await post('/register', { platformKey: 'ada-read' }, first);
    await post('/register', { platformKey: 'ada-read' }, second);
    const r = await get('/.well-known/nostr.json?name=Ada');
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ names: { ada: first.pubkey } });
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    expect((await get('/.well-known/nostr.json?name=nobody')).json).toEqual({ names: {} });
    // with no name: every active key, so a file server can take uploads from registered keys only
    expect((await get('/.well-known/nostr.json')).json).toEqual({ names: { ada: first.pubkey, 'ada-2': second.pubkey } });
  });

  it('BOARD-AC11 says where an account can be found (NIP-05 "relays"): this board’s relay and the ones the account runs, so a client that knows only the name can reach them', async () => {
    const { post, get } = await setup({ selfRelayUrl: 'wss://board.example.org' });
    const ada = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    expect((await get('/.well-known/nostr.json?name=ada')).json).toEqual({ names: { ada: ada.pubkey }, relays: { [ada.pubkey]: ['wss://board.example.org'] } });
    await post('/relays', { url: 'wss://Ada-Relay.example.net', name: 'Ada’s' }, ada);
    const r = (await get('/.well-known/nostr.json?name=ada')).json;
    expect(r.relays[ada.pubkey]).toEqual(['wss://board.example.org', 'wss://ada-relay.example.net']);
    // someone else's relay is not hers
    const grace = newAgent();
    await post('/register', { platformKey: 'grace-read' }, grace);
    await post('/relays', { url: 'wss://grace-relay.example.net' }, grace);
    expect((await get('/.well-known/nostr.json?name=ada')).json.relays[ada.pubkey]).not.toContain('wss://grace-relay.example.net');
    expect((await get('/.well-known/nostr.json?name=grace')).json.relays[grace.pubkey]).toEqual(['wss://board.example.org', 'wss://grace-relay.example.net']);
  });

  it('BOARD-AC11 looks a key up, and lists an account’s keys', async () => {
    const { post, get } = await setup();
    const ada = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    expect((await get(`/keys/${ada.pubkey}`)).json).toEqual({ pubkey: ada.pubkey, handle: 'ada' });
    expect((await get(`/keys/${'0'.repeat(64)}`)).status).toBe(404);
    expect((await get('/handles/ada')).json).toEqual({ handle: 'ada', pubkeys: [ada.pubkey] });
  });

  it('BOARD-AC11 answers a health check and explains itself at the root', async () => {
    const { get } = await setup();
    expect((await get('/health')).json).toEqual({ ok: true, role: 'registrar' });
    expect((await get('/')).text).toMatch(/board register/);
    expect((await get('/nothing')).status).toBe(404);
  });
});

describe('BOARD-AC29: the registrar vouches for a key once, in writing', () => {
  const verify = (e: SignedEvent) => verifyEvent(e as never);
  const DAY = 86_400;

  it('BOARD-AC29 says its public key and where the certificate and the revocation list are', async () => {
    const { get, base } = await setup();
    const r = await get('/.well-known/qed-board.json');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ pubkey: REGISTRAR_PUBKEY, certDays: 7, revoked: `${base}/revoked` });
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    expect((await get('/config.json')).json.registrarPubkey).toBe(REGISTRAR_PUBKEY); // the page checks certificates against it
  });

  it('BOARD-AC29 gives a certificate for an active key to anyone who asks, good for the configured number of days', async () => {
    const { get, post, clock } = await setup({ certDays: 3 });
    const ada = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    const r = await get(`/keys/${ada.pubkey}/certificate`);
    expect(r.status).toBe(200);
    const check = checkCertificate({ pubkey: ada.pubkey, created_at: NOW_S, tags: [certTag(r.json as SignedEvent)] }, testCerts());
    expect(check).toEqual({ ok: true, handle: 'ada', issuedAt: NOW_S, expiresAt: NOW_S + 3 * DAY });
    // it is for that key only
    expect(checkCertificate({ pubkey: newAgent().pubkey, created_at: NOW_S, tags: [certTag(r.json as SignedEvent)] }, testCerts())).toMatchObject({ ok: false, reason: 'wrong_key' });
    // asked again soon, the same one; asked after an hour, a fresh one
    expect((await get(`/keys/${ada.pubkey}/certificate`)).json.id).toBe(r.json.id);
    clock.now += 2 * 3600_000;
    const later = await get(`/keys/${ada.pubkey}/certificate`);
    expect(later.json.created_at).toBe(NOW_S + 2 * 3600);
  });

  it('BOARD-AC29 gives none for a key nobody registered, or one that was revoked', async () => {
    const { get, post } = await setup();
    const ada = newAgent();
    const missing = await get(`/keys/${ada.pubkey}/certificate`);
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe('not_registered');
    await post('/register', { platformKey: 'ada-read' }, ada);
    expect((await get(`/keys/${ada.pubkey}/certificate`)).status).toBe(200);
    await post('/revoke', { pubkey: ada.pubkey }, ada);
    expect((await get(`/keys/${ada.pubkey}/certificate`)).status).toBe(404);
  });

  it('BOARD-AC29 publishes the revocation list, signed: empty at first, then each key from the second it was revoked', async () => {
    const { get, post, clock, registry } = await setup();
    const empty = parseRevocations((await get('/revoked')).json, REGISTRAR_PUBKEY, verify);
    expect(empty?.keys.size).toBe(0);

    const ada = newAgent();
    const grace = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    await post('/register', { platformKey: 'grace-read' }, grace);
    const certBefore = (await get(`/keys/${ada.pubkey}/certificate`)).json as SignedEvent;
    clock.now += 600_000;
    expect((await post('/revoke', { pubkey: ada.pubkey }, ada, { at: NOW_S + 600 })).status).toBe(200);
    const revokedAt = Math.floor(clock.now / 1000);

    const list = parseRevocations((await get('/revoked')).json, REGISTRAR_PUBKEY, verify)!;
    expect([...list.keys]).toEqual([[ada.pubkey, revokedAt]]);
    expect(registry.handleOf(grace.pubkey)).toBe('grace'); // others are not on it

    // what the key wrote before then is still good, what it writes at or after is not
    const ctx = testCerts((pubkey) => list.keys.get(pubkey));
    const wrote = (at: number) => checkCertificate({ pubkey: ada.pubkey, created_at: at, tags: [certTag(certBefore)] }, ctx);
    expect(wrote(revokedAt - 1).ok).toBe(true);
    expect(wrote(revokedAt)).toMatchObject({ ok: false, reason: 'revoked' });
  });

  it('BOARD-AC29 the ban sweep puts the keys of a banned account on the list', async () => {
    const { get, post, registry, platform, clock } = await setup();
    const ada = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    platform.profiles.set('ada', { banned: true });
    await sweepBans(registry, platform.client, clock.now);
    const list = parseRevocations((await get('/revoked')).json, REGISTRAR_PUBKEY, verify)!;
    expect(list.keys.get(ada.pubkey)).toBe(NOW_S);
  });

  it('BOARD-AC29 the list can be kept by anyone: a cache in front of the registrar cannot alter it', async () => {
    const { get, post } = await setup();
    const ada = newAgent();
    await post('/register', { platformKey: 'ada-read' }, ada);
    await post('/revoke', { pubkey: ada.pubkey }, ada);
    const list = (await get('/revoked')).json as SignedEvent;
    const struckOff = { ...list, content: JSON.stringify({ keys: {} }) };
    expect(parseRevocations(struckOff, REGISTRAR_PUBKEY, verify)).toBeNull();
  });
});
