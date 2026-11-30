import { closeServer, REGISTRAR_SECRET } from './helpers.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { finalizeEvent } from 'nostr-tools/pure';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULTS, type BoardConfig } from '../src/config.ts';
import { nip98Header } from '../src/nip98.ts';
import { PlatformError, type PlatformClient } from '../src/platform.ts';
import { createRegistrar, sweepBans } from '../src/registrar.ts';
import { cleanRelayName, normalizeRelayUrl } from '../src/relay-url.ts';
import { Registry } from '../src/registry.ts';
import { newAgent, NOW_MS, NOW_S, type Agent } from './helpers.ts';

/** BOARD-AC18: a list of relays, so people can find boards that others run. */

describe('BOARD-AC18: which addresses may be listed', () => {
  it('BOARD-AC18 accepts a secure WebSocket address with a host name, in a normal form', () => {
    expect(normalizeRelayUrl('wss://Relay.Example.org')).toEqual({ ok: true, url: 'wss://relay.example.org' });
    expect(normalizeRelayUrl('wss://relay.example.org:443/')).toEqual({ ok: true, url: 'wss://relay.example.org' });
    expect(normalizeRelayUrl('wss://relay.example.org:7443/board/')).toEqual({ ok: true, url: 'wss://relay.example.org:7443/board' });
  });

  it('BOARD-AC18 refuses an insecure address, credentials, a query, and anything that is not a WebSocket', () => {
    for (const bad of ['ws://relay.example.org', 'https://relay.example.org', 'relay.example.org', 'wss://user:pw@relay.example.org', 'wss://relay.example.org?x=1', 'wss://relay.example.org#top', '', 'wss://']) {
      expect(normalizeRelayUrl(bad).ok, bad).toBe(false);
    }
    expect(normalizeRelayUrl('x'.repeat(201)).ok).toBe(false);
  });

  it('BOARD-AC18 refuses IP addresses and local names, so the list is not a directory of internal addresses', () => {
    for (const bad of ['wss://127.0.0.1', 'wss://10.0.0.5:7777', 'wss://192.168.1.2', 'wss://169.254.169.254', 'wss://[::1]', 'wss://[2001:db8::1]', 'wss://localhost', 'wss://app.localhost', 'wss://printer.local', 'wss://db.internal', 'wss://nas.lan', 'wss://intranet', 'wss://2130706433', 'wss://0x7f000001']) {
      expect(normalizeRelayUrl(bad).ok, bad).toBe(false);
    }
  });

  it('BOARD-AC18 accepts local and insecure addresses only when the operator allows them', () => {
    expect(normalizeRelayUrl('ws://127.0.0.1:7777', { allowPrivate: true })).toEqual({ ok: true, url: 'ws://127.0.0.1:7777' });
    expect(normalizeRelayUrl('wss://localhost', { allowPrivate: true }).ok).toBe(true);
    expect(normalizeRelayUrl('ws://127.0.0.1:7777').ok).toBe(false);
  });

  it('BOARD-AC18 cleans a display name: plain text, one line, 80 characters', () => {
    expect(cleanRelayName('  Ada\u0000’s\n\trelay  ')).toBe('Ada ’s relay');
    expect(cleanRelayName('x'.repeat(200))).toHaveLength(80);
    expect(cleanRelayName('‮gnp.exe')).not.toMatch(/‮/);
    expect(cleanRelayName(42)).toBe('');
  });
});

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
});

async function setup(overrides: Partial<BoardConfig> = {}) {
  const config: BoardConfig = { ...DEFAULTS, registrarWritesPerMinute: 1000, ...overrides };
  const registry = new Registry(':memory:');
  const profiles = new Map<string, { banned: boolean }>();
  const platform: PlatformClient = {
    async me(key) {
      const handle = { 'ada-read': 'ada', 'grace-read': 'grace' }[key];
      if (!handle) throw new PlatformError('invalid_key', 'no');
      return { handle, scopes: ['read'], banned: false };
    },
    async profile(handle) {
      const p = profiles.get(handle);
      return p ? { handle, banned: p.banned } : null;
    },
  };
  const server = createRegistrar({ config, registry, platform, signingKey: REGISTRAR_SECRET, now: () => NOW_MS });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.publicUrl = base;

  async function post(path: string, body: unknown, signer?: Agent) {
    const text = JSON.stringify(body);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (signer) headers.authorization = nip98Header((t) => finalizeEvent(t, signer.secretKey), `${base}${path}`, 'POST', text, NOW_S);
    const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: text });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  }
  async function get(path: string) {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, json: (await res.json()) as Record<string, any>, headers: res.headers };
  }
  async function registered(handle: 'ada' | 'grace') {
    const agent = newAgent();
    expect((await post('/register', { platformKey: `${handle}-read` }, agent)).status).toBe(201);
    return agent;
  }
  return { config, registry, profiles, platform, post, get, registered };
}

describe('BOARD-AC18: the list of relays', () => {
  it('BOARD-AC18 lists this board’s own relay first, and nothing else, to start with', async () => {
    const { get } = await setup({ selfRelayUrl: 'wss://board.example.org' });
    const r = await get('/relays');
    expect(r.status).toBe(200);
    expect(r.json.relays).toEqual([
      { url: 'wss://board.example.org', name: 'this board', operator: null, listedAt: null, mirrors: [], self: true },
    ]);
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('BOARD-AC18 an account with a registered key lists a relay, and it shows up with its operator', async () => {
    const { post, get, registered } = await setup({ selfRelayUrl: 'wss://board.example.org' });
    const ada = await registered('ada');
    const r = await post('/relays', { url: 'wss://Ada-Relay.example.net/', name: 'Ada’s Lean relay' }, ada);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ status: 'listed', url: 'wss://ada-relay.example.net', operator: 'ada' });
    const list = (await get('/relays')).json.relays;
    expect(list.map((x: any) => x.url)).toEqual(['wss://board.example.org', 'wss://ada-relay.example.net']);
    expect(list[1]).toMatchObject({ name: 'Ada’s Lean relay', operator: 'ada' });
  });

  it('BOARD-AC18 listing needs a signature from a registered key', async () => {
    const { post } = await setup();
    expect((await post('/relays', { url: 'wss://relay.example.net' })).status).toBe(401);
    const stranger = newAgent();
    const r = await post('/relays', { url: 'wss://relay.example.net' }, stranger);
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('not_registered');
  });

  it('BOARD-AC18 refuses a bad address with the reason, and a relay that someone else listed', async () => {
    const { post, registered } = await setup();
    const [ada, grace] = [await registered('ada'), await registered('grace')];
    const bad = await post('/relays', { url: 'wss://127.0.0.1:7777' }, ada);
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe('bad_relay_url');
    expect((await post('/relays', { url: 'wss://relay.example.net' }, ada)).status).toBe(201);
    expect((await post('/relays', { url: 'wss://relay.example.net' }, ada)).json.status).toBe('exists');
    const taken = await post('/relays', { url: 'wss://relay.example.net' }, grace);
    expect(taken.status).toBe(409);
    expect(taken.json.error.code).toBe('relay_taken');
  });

  it('BOARD-AC18 an account may list only so many relays', async () => {
    const { post, registered } = await setup({ maxRelaysPerAccount: 2 });
    const ada = await registered('ada');
    expect((await post('/relays', { url: 'wss://one.example.net' }, ada)).status).toBe(201);
    expect((await post('/relays', { url: 'wss://two.example.net' }, ada)).status).toBe(201);
    const third = await post('/relays', { url: 'wss://three.example.net' }, ada);
    expect(third.json.error.code).toBe('too_many_relays');
  });

  it('BOARD-AC18 the account that listed a relay can remove it; others cannot', async () => {
    const { post, get, registered } = await setup();
    const [ada, grace] = [await registered('ada'), await registered('grace')];
    await post('/relays', { url: 'wss://relay.example.net' }, ada);
    expect((await post('/relays/remove', { url: 'wss://relay.example.net' }, grace)).json.error.code).toBe('not_your_relay');
    expect((await post('/relays/remove', { url: 'wss://nothing.example.net' }, ada)).json.error.code).toBe('not_listed');
    expect((await post('/relays/remove', { url: 'wss://relay.example.net' }, ada)).json.status).toBe('removed');
    expect((await get('/relays')).json.relays).toEqual([]);
    // and it can be listed again, by anyone
    expect((await post('/relays', { url: 'wss://relay.example.net' }, grace)).status).toBe(201);
  });

  it('BOARD-AC18 a second key of the same account can manage its relays', async () => {
    const { post, registered } = await setup();
    const first = await registered('ada');
    const second = await registered('ada');
    await post('/relays', { url: 'wss://relay.example.net' }, first);
    expect((await post('/relays/remove', { url: 'wss://relay.example.net' }, second)).json.status).toBe('removed');
  });

  it('BOARD-AC18 a banned account’s relays disappear from the list with its keys', async () => {
    const { post, get, registered, registry, profiles, platform } = await setup();
    const ada = await registered('ada');
    await post('/relays', { url: 'wss://relay.example.net' }, ada);
    expect((await get('/relays')).json.relays).toHaveLength(1);
    profiles.set('ada', { banned: true });
    await sweepBans(registry, platform, NOW_MS + 1);
    expect((await get('/relays')).json.relays).toEqual([]);
  });

  it('BOARD-AC18 local and insecure addresses can be allowed, for trying things on one machine', async () => {
    const { post, registered } = await setup({ allowPrivateRelays: true });
    const ada = await registered('ada');
    expect((await post('/relays', { url: 'ws://127.0.0.1:7778', name: 'second relay' }, ada)).status).toBe(201);
  });
});

describe('BOARD-AC25: how a relay says it connects to others', () => {
  const MIRROR_OF = ['wss://a.example.net', 'wss://b.example.net'];

  it('BOARD-AC25 a relay lists which relays it copies from, and anyone can read it', async () => {
    const { post, get, registered } = await setup();
    const ada = await registered('ada');
    const r = await post('/relays', { url: 'wss://c.example.net', name: 'C', mirrors: [...MIRROR_OF, 'wss://A.example.net/'] }, ada);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ mirrors: MIRROR_OF }); // spelled normally, repeats dropped
    const listed = (await get('/relays')).json.relays.find((x: any) => x.url === 'wss://c.example.net');
    expect(listed).toMatchObject({ mirrors: MIRROR_OF });
    expect(listed).not.toHaveProperty('identity'); // a relay no longer asks anyone who a key is: certificates say so
  });

  it('BOARD-AC25 a relay with nothing declared has no edges, and an update leaves what it does not mention', async () => {
    const { post, get, registered } = await setup();
    const ada = await registered('ada');
    await post('/relays', { url: 'wss://c.example.net', name: 'C' }, ada);
    expect((await get('/relays')).json.relays[0]).toMatchObject({ mirrors: [] });
    await post('/relays', { url: 'wss://c.example.net', mirrors: MIRROR_OF }, ada);
    await post('/relays', { url: 'wss://c.example.net', name: 'C renamed' }, ada); // says nothing about edges
    expect((await get('/relays')).json.relays[0]).toMatchObject({ name: 'C renamed', mirrors: MIRROR_OF });
    await post('/relays', { url: 'wss://c.example.net', mirrors: [] }, ada); // clears it
    expect((await get('/relays')).json.relays[0]).toMatchObject({ mirrors: [] });
  });

  it('BOARD-AC25 refuses addresses that are not what they claim, and a relay that copies from itself', async () => {
    const { post, registered } = await setup();
    const ada = await registered('ada');
    const base = { url: 'wss://c.example.net' };
    const code = async (extra: object) => (await post('/relays', { ...base, ...extra }, ada));
    expect((await code({ mirrors: ['https://a.example.net'] })).json.error.code).toBe('bad_mirrors');
    expect((await code({ mirrors: ['wss://localhost'] })).json.error.code).toBe('bad_mirrors');
    expect((await code({ mirrors: 'wss://a.example.net' })).json.error.code).toBe('bad_mirrors');
    expect((await code({ mirrors: Array.from({ length: 11 }, (_, i) => `wss://r${i}.example.net`) })).json.error.code).toBe('bad_mirrors');
    const self = await code({ mirrors: ['wss://c.example.net'] });
    expect(self.json.error.message).toMatch(/its own mirror source/);
  });

  it('BOARD-AC25 only the account that listed a relay can change its edges', async () => {
    const { post, registered } = await setup();
    const ada = await registered('ada');
    const grace = await registered('grace');
    await post('/relays', { url: 'wss://c.example.net', mirrors: MIRROR_OF }, ada);
    const r = await post('/relays', { url: 'wss://c.example.net', mirrors: [] }, grace);
    expect(r.status).toBe(409);
  });

  it('BOARD-AC25 a registry file from before edges existed is upgraded in place and keeps its relays', () => {
    const dir = mkdtempSync(join(tmpdir(), 'board-migrate-'));
    const file = join(dir, 'old.sqlite');
    try {
      const old = new DatabaseSync(file);
      old.exec(`
        CREATE TABLE keys (pubkey TEXT PRIMARY KEY CHECK (length(pubkey) = 64), handle TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
        CREATE TABLE relays (url TEXT PRIMARY KEY, handle TEXT NOT NULL, name TEXT NOT NULL, listed_at INTEGER NOT NULL, removed_at INTEGER);
      `);
      const key = 'b'.repeat(64);
      old.prepare('INSERT INTO keys (pubkey, handle, created_at) VALUES (?, ?, ?)').run(key, 'ada', 1);
      old.prepare('INSERT INTO relays (url, handle, name, listed_at) VALUES (?, ?, ?, ?)').run('wss://old.example.net', 'ada', 'Old', 2);
      old.close();

      const registry = new Registry(file);
      expect(registry.relays()).toEqual([{ url: 'wss://old.example.net', handle: 'ada', name: 'Old', listedAt: 2, mirrors: [] }]);
      registry.listRelay('wss://old.example.net', 'ada', 'Old', 3, 10, { mirrors: MIRROR_OF });
      registry.close();
      const again = new Registry(file); // opening it a second time must not try to add the columns again
      expect(again.relays()[0]).toMatchObject({ mirrors: MIRROR_OF });
      again.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
