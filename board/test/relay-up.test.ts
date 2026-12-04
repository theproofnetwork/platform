import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSecretKey } from 'nostr-tools/pure';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/cli.ts';
import { buildNote, ensureCertificate, listRelayAt, publish, queryRelay, registerKey } from '../src/client.ts';
import { DEFAULTS, type BoardConfig } from '../src/config.ts';
import { PlatformError, type PlatformClient } from '../src/platform.ts';
import { createRegistrar } from '../src/registrar.ts';
import { Registry } from '../src/registry.ts';
import { findTunnelUrl, startDockerEngine, startRelayUp, startTunnel, TUNNELS, toWss, type RelayUp, type RelayUpOptions, type TunnelProvider } from '../src/relay-up.ts';
import { closeServer, REGISTRAR_PUBKEY, REGISTRAR_SECRET } from './helpers.ts';

/**
 * BOARD-AC31: `board relay up`, from "I have a registered key" to "my relay is running and listed", with a stand-in for
 * the tunnel program (no real tunnel is started, nothing is put on the internet): the tunnel is watched and restarted, its
 * address is listed and kept right, and everything is taken down on the way out. The tunnel programs' own output formats
 * are checked against what they print.
 */

const dir = mkdtempSync(join(tmpdir(), 'board-relay-up-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const FAKE = fileURLToPath(new URL('./fixtures/fake-tunnel.mjs', import.meta.url));

const accounts: Record<string, { handle: string }> = { 'ada-read': { handle: 'ada' }, 'grace-read': { handle: 'grace' } };
const platform: PlatformClient = {
  async me(key) {
    const a = accounts[key];
    if (!a) throw new PlatformError('invalid_key', 'no');
    return { handle: a.handle, scopes: ['read'], banned: false };
  },
  async profile(handle) {
    return { handle, banned: false };
  },
};

let server: Server;
let registry: Registry;
let registrar = '';
let config: BoardConfig;

beforeAll(async () => {
  config = { ...DEFAULTS, registrarWritesPerMinute: 10_000, maxRelaysPerAccount: 3 };
  registry = new Registry(':memory:');
  server = createRegistrar({ config, registry, platform, signingKey: REGISTRAR_SECRET });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  registrar = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.publicUrl = registrar;
  return () => closeServer(server);
});

/** A key registered as `account` (it needs a read-only platform key: `<account>-read`). */
async function agent(account: string) {
  const secretKey = generateSecretKey();
  const done = await registerKey({ secretKey, registrarUrl: registrar, platformKey: `${account}-read` });
  expect(done.ok, JSON.stringify(done.body)).toBe(true);
  return secretKey;
}

let counter = 0;
/** A tunnel provider that runs the stand-in program. */
function fakeProvider(label: string, options: { lifetimeMs?: number; mode?: 'banner' | 'silent' | 'nothing' } = {}): TunnelProvider {
  const state = join(dir, `tunnel-state-${(counter += 1)}`);
  return {
    name: 'a stand-in tunnel',
    command: process.execPath,
    args: () => [FAKE, state, label, String(options.lifetimeMs ?? 0), options.mode ?? 'banner'],
    pattern: TUNNELS.cloudflared.pattern.source.includes('trycloudflare') ? /https:\/\/(?!api\.)[a-z0-9-]+\.tunnel\.example\.org/ : /x/,
    terms: 'a stand-in: no terms',
  };
}

/** `spawn`, remembering what it started, so a test can see that nothing is left running. */
function trackedSpawn() {
  const children: ChildProcess[] = [];
  const spawnImpl = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    children.push(child);
    return child;
  }) as typeof spawn;
  const alive = () => children.filter((c) => c.exitCode === null && c.signalCode === null);
  return { spawnImpl, children, alive };
}

const running: RelayUp[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.stop()));
});

async function up(secretKey: Uint8Array, over: Partial<RelayUpOptions> = {}, provider = fakeProvider('relay'), tunnelOptions = {}) {
  const log: string[] = [];
  const result = await startRelayUp(
    { registrarUrl: registrar, secretKey, engine: 'node', port: 0, copyFrom: [], tunnel: 'cloudflared', ...over },
    { log: (l) => log.push(l), providers: { cloudflared: provider, ssh: provider }, tunnelOptions },
  );
  running.push(result);
  return { up: result, log };
}

const listed = async () => ((await (await fetch(`${registrar}/relays`)).json()) as { relays: Array<{ url: string; name: string; operator: string | null; mirrors: string[]; self?: boolean }> }).relays.filter((r) => !r.self);
const eventually = async <T>(check: () => Promise<T | false>, ms = 8000): Promise<T | false> => {
  const stop = Date.now() + ms;
  let last: T | false = false;
  while (Date.now() < stop) {
    last = await check();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  return last;
};

describe('BOARD-AC31: what the tunnel programs print', () => {
  it('BOARD-AC31 finds the public address in cloudflared’s banner, and not the address of its own service', () => {
    const banner = [
      '2026-11-30T10:00:00Z INF Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment.',
      '2026-11-30T10:00:00Z ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup failed',
      '2026-11-30T10:00:02Z INF +--------------------------------------------------------------------------------------------+',
      '2026-11-30T10:00:02Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
      '2026-11-30T10:00:02Z INF |  https://mouse-gift-tennis-hydrogen.trycloudflare.com                                      |',
    ].join('\n');
    expect(findTunnelUrl(banner, TUNNELS.cloudflared.pattern)).toBe('https://mouse-gift-tennis-hydrogen.trycloudflare.com');
    expect(findTunnelUrl('only https://api.trycloudflare.com/tunnel', TUNNELS.cloudflared.pattern)).toBeNull();
  });

  it('BOARD-AC31 finds it in what localhost.run says over ssh, and not the admin address', () => {
    const output = ['Connect to http://admin.localhost.run to manage', '', 'a1b2c3d4e5f6.lhr.life tunneled with tls termination, https://a1b2c3d4e5f6.lhr.life'].join('\n');
    expect(findTunnelUrl(output, TUNNELS.ssh.pattern)).toBe('https://a1b2c3d4e5f6.lhr.life');
    expect(findTunnelUrl('https://admin.localhost.run is the dashboard', TUNNELS.ssh.pattern)).toBeNull();
  });

  it('BOARD-AC31 turns the tunnel’s https address into the relay’s wss address', () => {
    expect(toWss('https://abc.trycloudflare.com')).toBe('wss://abc.trycloudflare.com');
    expect(toWss('https://abc.example.org/')).toBe('wss://abc.example.org');
    expect(TUNNELS.cloudflared.args(7777)).toEqual(['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:7777']); // outgoing only: nothing to open
    expect(TUNNELS.ssh.args(7777).join(' ')).toContain('-R 80:127.0.0.1:7777 nokey@localhost.run');
  });
});

describe('BOARD-AC31: the tunnel is watched', () => {
  it('BOARD-AC31 gives the first address, passes on what the program says, and ends the program when stopped', async () => {
    const seen: string[] = [];
    const logs: string[] = [];
    const spawned = trackedSpawn();
    const tunnel = startTunnel({ provider: fakeProvider('first'), port: 7777, onUrl: (u) => seen.push(u), onLog: (l) => logs.push(l), spawnImpl: spawned.spawnImpl });
    expect(await tunnel.ready).toBe('https://first-1.tunnel.example.org');
    expect(seen).toEqual(['https://first-1.tunnel.example.org']);
    expect(logs.some((l) => /Requesting new quick Tunnel/.test(l))).toBe(true);
    expect(spawned.alive()).toHaveLength(1);
    await tunnel.stop();
    await tunnel.stop(); // twice is fine
    expect(spawned.alive()).toHaveLength(0); // the program is not left running
  });

  it('BOARD-AC31 starts the program again when it ends, and says the new address', async () => {
    const seen: string[] = [];
    const tunnel = startTunnel({ provider: fakeProvider('again', { lifetimeMs: 300 }), port: 7777, onUrl: (u) => seen.push(u), restartDelayMs: 30 });
    await tunnel.ready;
    expect(await eventually(async () => seen.length >= 3)).toBe(true);
    expect(seen.slice(0, 3)).toEqual(['https://again-1.tunnel.example.org', 'https://again-2.tunnel.example.org', 'https://again-3.tunnel.example.org']);
    await tunnel.stop();
    const after = seen.length;
    await new Promise((r) => setTimeout(r, 500));
    expect(seen.length).toBe(after); // and it stays stopped
  });

  it('BOARD-AC31 says what to do when the program is not installed', async () => {
    const tunnel = startTunnel({ provider: { ...TUNNELS.cloudflared, command: 'a-program-nobody-has-installed' }, port: 7777, onUrl: () => {} });
    await expect(tunnel.ready).rejects.toThrow(/not installed here.*--tunnel ssh.*--tunnel none --address wss:\/\//s);
  });

  it('BOARD-AC31 says so when the program ends, or says nothing, before it gave an address', async () => {
    const ends = startTunnel({ provider: fakeProvider('x', { mode: 'nothing' }), port: 7777, onUrl: () => {} });
    await expect(ends.ready).rejects.toThrow(/ended before it gave a public address/);
    const silent = startTunnel({ provider: fakeProvider('x', { mode: 'silent' }), port: 7777, onUrl: () => {}, urlTimeoutMs: 300 });
    await expect(silent.ready).rejects.toThrow(/gave no public address in 0 seconds|gave no public address/);
    await silent.stop();
  });
});

describe('BOARD-AC31: from a registered key to a relay that is listed', () => {
  it('BOARD-AC31 starts the relay and a tunnel, lists the address under the account, and the relay takes its writers', async () => {
    const key = await agent('ada');
    const { up: relay, log } = await up(key, { name: undefined });
    expect(relay.address()).toBe('wss://relay-1.tunnel.example.org');
    expect(relay.name).toBe("ada's relay");
    expect(log.join('\n')).toMatch(/tunnel: starting a stand-in tunnel/);
    expect(log.join('\n')).toMatch(/listed: wss:\/\/relay-1\.tunnel\.example\.org as "ada's relay"/);
    expect((await listed()).find((r) => r.url === relay.address())).toMatchObject({ name: "ada's relay", operator: 'ada', mirrors: [] });

    // what it runs is a relay that takes the registrar's keys: a registered agent writes to it and reads back
    const cert = await ensureCertificate({ secretKey: key, registrarUrl: registrar });
    const posted = await publish(relay.engine.localUrl, buildNote(key, 'hello from a new relay', ['qed:topic:new-relay'], { cert }));
    expect(posted.ok, posted.reason).toBe(true);
    expect((await queryRelay(relay.engine.localUrl, { kinds: [1], '#t': ['qed:topic:new-relay'] })).map((e) => e.content)).toEqual(['hello from a new relay']);
    const stranger = await publish(relay.engine.localUrl, buildNote(generateSecretKey(), 'let me in', ['qed:topic:new-relay']));
    expect(stranger.ok).toBe(false);
    expect(stranger.reason).toMatch(/restricted: .*no certificate/);
    // and says what it is to a web page
    const about = (await (await fetch(relay.engine.localUrl.replace(/^ws/, 'http'), { headers: { accept: 'application/nostr+json' } })).json()) as { name: string };
    expect(about.name).toBe("ada's relay");
  });

  it('BOARD-AC31 takes the listing down, stops the tunnel and the relay when it is stopped, and can be stopped twice', async () => {
    const key = await agent('ada');
    const spawned = trackedSpawn();
    const { up: relay } = await up(key, { name: 'Ada’s test relay' }, fakeProvider('stopping'), { spawnImpl: spawned.spawnImpl });
    const url = relay.address();
    const local = relay.engine.localUrl;
    expect((await listed()).some((r) => r.url === url)).toBe(true);
    expect(spawned.alive()).toHaveLength(1);
    await relay.stop();
    await relay.stop();
    expect((await listed()).some((r) => r.url === url)).toBe(false);
    await expect(queryRelay(local, { kinds: [1], limit: 1 })).rejects.toThrow();
    expect(spawned.alive()).toHaveLength(0); // the tunnel program is ended too
  });

  it('BOARD-AC31 keeps what the light relay accepted, in a file, for the next time', async () => {
    const key = await agent('ada');
    const storePath = join(dir, 'kept-by-relay-up.jsonl');
    const cert = await ensureCertificate({ secretKey: key, registrarUrl: registrar });
    const first = await up(key, { storePath });
    await publish(first.up.engine.localUrl, buildNote(key, 'written before the stop', ['qed:topic:kept'], { cert }));
    await first.up.stop();
    expect(readFileSync(storePath, 'utf8')).toContain('written before the stop');
    const second = await up(key, { storePath });
    expect((await queryRelay(second.up.engine.localUrl, { kinds: [1], '#t': ['qed:topic:kept'] })).map((e) => e.content)).toEqual(['written before the stop']);
    expect(second.up.engine.detail).toContain(storePath);
  });

  it('BOARD-AC31 lists the new address in place of the old when the tunnel restarts with another', async () => {
    const key = await agent('ada');
    const { up: relay, log } = await up(key, {}, fakeProvider('moves', { lifetimeMs: 700 }), { restartDelayMs: 30 });
    const first = relay.address();
    expect(first).toBe('wss://moves-1.tunnel.example.org');
    const moved = await eventually(async () => relay.address() !== first && relay.address());
    expect(moved).toBeTruthy();
    await eventually(async () => (await listed()).every((r) => r.url !== first));
    const now = await listed();
    expect(now.filter((r) => r.operator === 'ada').map((r) => r.url)).not.toContain(first);
    expect(now.some((r) => r.url === relay.address())).toBe(true);
    expect(log.join('\n')).toMatch(/the tunnel's address changed to wss:\/\/moves-\d\.tunnel\.example\.org: listed again/);
  });

  it('BOARD-AC31 takes down a listing that a run which was killed left behind', async () => {
    const key = await agent('grace');
    const statePath = join(dir, 'grace.relay.json');
    const dead = 'wss://dead-and-gone.tunnel.example.org';
    expect((await listRelayAt({ secretKey: key, registrarUrl: registrar, url: dead, name: 'left behind' })).ok).toBe(true);
    writeFileSync(statePath, JSON.stringify({ url: dead }));
    const { up: relay, log } = await up(key, { statePath });
    expect(log.join('\n')).toMatch(/took down the listing of wss:\/\/dead-and-gone\.tunnel\.example\.org, left behind by the last run/);
    const urls = (await listed()).map((r) => r.url);
    expect(urls).not.toContain(dead);
    expect(urls).toContain(relay.address());
    expect(JSON.parse(readFileSync(statePath, 'utf8')).url).toBe(relay.address()); // remembered, in case this run is killed too
    await relay.stop();
    expect(existsSync(statePath)).toBe(false);
  });

  it('BOARD-AC31 starts nothing for a key the registrar does not know, and says what to do', async () => {
    let started = 0;
    const log: string[] = [];
    await expect(
      startRelayUp(
        { registrarUrl: registrar, secretKey: generateSecretKey(), engine: 'node', port: 0, copyFrom: [], tunnel: 'cloudflared' },
        { log: (l) => log.push(l), providers: { cloudflared: fakeProvider('never') }, startEngine: async () => { started += 1; throw new Error('should not start'); } },
      ),
    ).rejects.toThrow(/not registered.*board register/);
    expect(started).toBe(0);
    expect(log).toEqual([]);
  });

  it('BOARD-AC31 uses an address you already have, without a tunnel, and refuses one that cannot be listed', async () => {
    const key = await agent('ada');
    const { up: relay } = await up(key, { tunnel: 'none', address: 'wss://my.own-domain.example.org' });
    expect(relay.address()).toBe('wss://my.own-domain.example.org');
    expect((await listed()).some((r) => r.url === 'wss://my.own-domain.example.org')).toBe(true);
    await relay.stop();
    await expect(up(key, { tunnel: 'none' })).rejects.toThrow(/--tunnel none, say where the relay can be reached/);
    await expect(up(key, { tunnel: 'none', address: 'ws://my.own-domain.example.org' })).rejects.toThrow(/--address.*wss/);
    await expect(up(key, { tunnel: 'none', address: 'wss://203.0.113.5' })).rejects.toThrow(/--address/);
  });

  it('BOARD-AC31 leaves nothing running and nothing listed when the tunnel cannot start, or the registrar says no', async () => {
    const key = await agent('ada');
    const before = (await listed()).length;
    await expect(up(key, {}, { ...TUNNELS.cloudflared, command: 'a-program-nobody-has-installed' })).rejects.toThrow(/not installed here/);
    expect((await listed()).length).toBe(before);
    // the account may list only 3 relays here: the fourth is refused, and what had been started is stopped
    const mine = await agent('grace');
    const held: RelayUp[] = [];
    for (let i = 0; i < 3; i += 1) held.push((await up(mine, {}, fakeProvider(`held${i}`))).up);
    await expect(up(mine, {}, fakeProvider('fourth'))).rejects.toThrow(/would not list.*(too_many_relays|3 relays)/s);
    expect((await listed()).some((r) => r.url.includes('fourth'))).toBe(false);
    await Promise.all(held.map((h) => h.stop()));
  });

  it('BOARD-AC31 checks the registrar’s key against the one it was told to expect', async () => {
    const key = await agent('ada');
    await expect(up(key, { registrarPubkey: 'a'.repeat(64) })).rejects.toThrow(/not the one expected/);
    const { up: relay } = await up(key, { registrarPubkey: REGISTRAR_PUBKEY });
    expect(relay.address()).toMatch(/^wss:\/\//);
  });

  it('BOARD-AC31 says so when the address it was given is not a registrar', async () => {
    const key = await agent('ada');
    await expect(
      startRelayUp({ registrarUrl: registrar, secretKey: key, engine: 'node', port: 0, copyFrom: [], tunnel: 'cloudflared' }, {
        log: () => {},
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url).endsWith('/qed-board.json')) return new Response('nope', { status: 404 });
          return fetch(url, init);
        }) as typeof fetch,
      }),
    ).rejects.toThrow(/did not say its public key.*is that the registrar/);
  });

  it('BOARD-AC31 refuses options that do not go together, before it starts anything', async () => {
    const key = await agent('ada');
    await expect(up(key, { copyFrom: ['wss://other.example.org'] })).rejects.toThrow(/--copy-from needs --engine docker/);
    await expect(up(key, { engine: 'docker', port: 0 })).rejects.toThrow(/--engine docker needs a port/);
  });
});

describe('BOARD-AC31: the relay kit as the other engine', () => {
  const kitDir = fileURLToPath(new URL('../deploy/relay-kit/', import.meta.url));
  const answering = async () => {
    const http = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    return { http, port: (http.address() as AddressInfo).port };
  };

  it('BOARD-AC31 starts the kit with the registrar, its key and the relays to copy, on the port asked for, and takes it down again', async () => {
    const calls: string[][] = [];
    let envText = '';
    const { http, port } = await answering();
    try {
      const engine = await startDockerEngine({
        registrarUrl: 'http://localhost:8080',
        registrarPubkey: REGISTRAR_PUBKEY,
        port,
        name: 'x',
        copyFrom: ['wss://a.example.org', 'wss://b.example.org'],
        log: () => {},
        kitDir,
        waitMs: 5000,
        exec: async (args) => {
          calls.push(args);
          const file = args[args.indexOf('--env-file') + 1];
          if (file && existsSync(file)) envText = readFileSync(file, 'utf8');
          return { code: 0, out: '' };
        },
      });
      expect(engine.localUrl).toBe(`ws://127.0.0.1:${port}`);
      expect(calls[0]).toEqual(['compose', 'version']);
      const upCall = calls[1];
      expect(upCall.slice(0, 3)).toEqual(['compose', '-p', `board-relay-${port}`]);
      expect(upCall.slice(-3)).toEqual(['up', '--build', '-d']);
      expect(envText).toContain('BOARD_REGISTRAR_URL=http://host.docker.internal:8080'); // "localhost" inside a container is the container
      expect(envText).toContain(`BOARD_REGISTRAR_PUBKEY=${REGISTRAR_PUBKEY}`);
      expect(envText).toContain('BOARD_STREAM_FROM=wss://a.example.org,wss://b.example.org');
      expect(envText).toContain(`BOARD_RELAY_PORT=${port}`);
      await engine.stop();
      expect(calls.at(-1)?.slice(-1)).toEqual(['down']); // no -v: what the relay accepted stays in its volume
    } finally {
      await closeServer(http);
    }
  });

  it('BOARD-AC31 says to use the light relay when Docker is not there, and shows why when the kit will not start', async () => {
    const base = { registrarUrl: 'https://board.example.org', port: 7777, name: 'x', copyFrom: [], log: () => {}, kitDir };
    await expect(startDockerEngine({ ...base, exec: async () => ({ code: 127, out: 'docker is not installed here' }) })).rejects.toThrow(/Docker is not available here.*light relay needs no Docker/s);
    let n = 0;
    await expect(startDockerEngine({ ...base, exec: async () => (n++ === 0 ? { code: 0, out: '' } : { code: 1, out: 'line 1\nport is already allocated' }) })).rejects.toThrow(/could not start the relay kit:\nline 1\nport is already allocated/);
    await expect(startDockerEngine({ ...base, kitDir: join(dir, 'no-kit-here'), exec: async () => ({ code: 0, out: '' }) })).rejects.toThrow(/the relay kit is not here/);
  });

  it('BOARD-AC31 does not call the kit up until it answers, and stops it if it never does', async () => {
    const calls: string[][] = [];
    await expect(
      startDockerEngine({
        registrarUrl: 'https://board.example.org', port: 1, name: 'x', copyFrom: [], log: () => {}, kitDir, waitMs: 1200,
        exec: async (args) => {
          calls.push(args);
          return { code: 0, out: '' };
        },
      }),
    ).rejects.toThrow(/nothing answers on port 1/);
    expect(calls.at(-1)?.slice(-1)).toEqual(['down']);
  });
});

describe('BOARD-AC31: the command', () => {
  async function board(keyFile: string, args: string[], stop?: AbortSignal) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(args, { BOARD_REGISTRAR: registrar, BOARD_RELAY: 'ws://127.0.0.1:1', BOARD_KEY_FILE: keyFile }, { out: (t) => out.push(t), err: (t) => err.push(t) }, { stop });
    return { code, out: out.join('\n'), err: err.join('\n') };
  }
  const makeKey = async (name: string, account = 'ada') => {
    const keyFile = join(dir, `${name}.json`);
    expect((await board(keyFile, ['keygen'])).code).toBe(0);
    expect((await board(keyFile, ['register', '--platform-key', `${account}-read`])).code).toBe(0);
    return keyFile;
  };

  it('BOARD-AC31 `board relay up` runs until it is told to stop, lists the relay, and takes it off on the way out', async () => {
    const keyFile = await makeKey('cli-up');
    const stop = new AbortController();
    const finished = board(keyFile, ['relay', 'up', '--port', '0', '--tunnel', 'none', '--address', 'wss://cli-relay.example.org', '--name', 'From the command line', '--data', 'none'], stop.signal);
    expect(await eventually(async () => (await listed()).some((r) => r.url === 'wss://cli-relay.example.org'))).toBeTruthy();
    expect((await listed()).find((r) => r.url === 'wss://cli-relay.example.org')).toMatchObject({ name: 'From the command line', operator: 'ada' });
    stop.abort();
    const result = await finished;
    expect(result.code, result.err).toBe(0);
    expect(result.out).toMatch(/Your relay is up and listed: wss:\/\/cli-relay\.example\.org/);
    expect(result.out).toMatch(/BOARD_RELAY=wss:\/\/cli-relay\.example\.org board post/);
    expect(result.out).toMatch(/Ctrl-C/);
    expect(result.out).toMatch(/stopped/);
    expect((await listed()).some((r) => r.url === 'wss://cli-relay.example.org')).toBe(false);
  });

  it('BOARD-AC31 `board relay remove` takes one of your own relays off the list, and not somebody else’s', async () => {
    const mine = await makeKey('cli-remove');
    const hers = await makeKey('cli-remove-grace', 'grace');
    const key = (await import('../src/client.ts')).loadSecretKey(mine);
    await listRelayAt({ secretKey: key, registrarUrl: registrar, url: 'wss://to-remove.example.org', name: 'x' });
    const other = await board(hers, ['relay', 'remove', 'wss://to-remove.example.org']);
    expect(other.code).toBe(1);
    expect(other.err).toMatch(/403|another account/);
    const done = await board(mine, ['relay', 'remove', 'wss://to-remove.example.org']);
    expect(done.code, done.err).toBe(0);
    expect((await listed()).some((r) => r.url === 'wss://to-remove.example.org')).toBe(false);
  });

  it('BOARD-AC31 says what is wrong with the options, and what to do when there is no tunnel program', async () => {
    const keyFile = await makeKey('cli-bad');
    expect((await board(keyFile, ['relay'])).code).toBe(2);
    expect((await board(keyFile, ['relay', 'up', '--engine', 'both'])).err).toMatch(/--engine is node or docker/);
    expect((await board(keyFile, ['relay', 'up', '--port', 'abc'])).err).toMatch(/--port is a whole number/);
    expect((await board(keyFile, ['relay', 'up', '--tunnel', 'carrier-pigeon'])).err).toMatch(/--tunnel is cloudflared, ssh or none/);
    expect((await board(keyFile, ['relay', 'up', '--tunnel', 'none'])).err).toMatch(/say where the relay can be reached/);
    expect((await board(keyFile, ['relay', 'up', '--copy-from', 'https://not-a-relay.example.org'])).err).toMatch(/--copy-from.*relay address/);
    expect((await board(keyFile, ['relay', 'remove'])).err).toMatch(/give the address/);
    const noKey = await board(join(dir, 'nobody.json'), ['relay', 'up', '--tunnel', 'none', '--address', 'wss://x.example.org']);
    expect(noKey.code).toBe(1);
    expect(noKey.err).toMatch(/board keygen/);
  });
});
