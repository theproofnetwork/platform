import { closeServer, REGISTRAR_SECRET, registryCerts, testCerts } from './helpers.ts';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyEvent } from 'nostr-tools/pure';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/cli.ts';
import { blossomAuthHeader, fileTag, relayList } from '../src/client.ts';
import { DEFAULTS, type BoardConfig } from '../src/config.ts';
import { startDevRelay, type DevRelay } from '../src/dev-relay.ts';
import { PlatformError, type PlatformClient } from '../src/platform.ts';
import { SlidingWindow } from '../src/ratelimit.ts';
import { createRegistrar } from '../src/registrar.ts';
import { Registry } from '../src/registry.ts';
import { newAgent } from './helpers.ts';

/**
 * BOARD-AC19: several relays, and files through a Blossom server.
 * The Blossom server here is a small stand-in that checks what a real one checks
 * (BUD-02 upload, BUD-11 authorization); the same is tried against the real
 * reference server in test/relay.e2e.test.ts.
 */

describe('BOARD-AC19: relay addresses and file tags', () => {
  it('BOARD-AC19 reads one relay or several, separated by commas or spaces, without repeats or trailing slashes', () => {
    expect(relayList('wss://a.example')).toEqual(['wss://a.example']);
    expect(relayList('wss://a.example/, wss://b.example  wss://a.example')).toEqual(['wss://a.example', 'wss://b.example']);
    expect(relayList('')).toEqual([]);
  });

  it('BOARD-AC19 describes an attached file with the standard imeta tag', () => {
    const tag = fileTag({ url: 'https://files.example/ab.pdf', sha256: 'ab'.repeat(32), size: 12, type: 'application/pdf', uploaded: 1 });
    expect(tag).toEqual(['imeta', 'url https://files.example/ab.pdf', 'm application/pdf', `x ${'ab'.repeat(32)}`, 'size 12']);
  });

  it('BOARD-AC19 signs a Blossom request as a kind-24242 event for one action, one blob and a short time, base64url without padding', () => {
    const agent = newAgent();
    const sha = 'cd'.repeat(32);
    const header = blossomAuthHeader(agent.secretKey, 'upload', { sha256: sha, nowSeconds: 1_800_000_000 });
    expect(header.startsWith('Nostr ')).toBe(true);
    const encoded = header.slice(6);
    expect(encoded).not.toMatch(/[+/=]/);
    const event = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    expect(verifyEvent(event)).toBe(true);
    expect(event.kind).toBe(24242);
    expect(event.pubkey).toBe(agent.pubkey);
    expect(event.tags).toContainEqual(['t', 'upload']);
    expect(event.tags).toContainEqual(['x', sha]);
    expect(event.tags).toContainEqual(['expiration', String(1_800_000_300)]);
  });
});

// ---------------------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), 'board-files-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let platformless: PlatformClient;
let registrarServer: Server;
let blossomServer: Server;
let relayOne: DevRelay;
let relayTwo: DevRelay;
let closedRelay: DevRelay;
let registry: Registry;
let config: BoardConfig;
let env: Record<string, string>;
const stored = new Map<string, { data: Buffer; type: string }>();
const blossomLog: Array<{ pubkey: string; sha256: string }> = [];

function blossomHandler(base: () => string): Parameters<typeof createServer>[1] {
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (req.method === 'PUT' && url.pathname === '/upload') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const data = Buffer.concat(chunks);
      const sha256 = createHash('sha256').update(data).digest('hex');
      // BUD-11: a signed kind 24242 event, verb "upload", this blob, not expired
      try {
        const header = String(req.headers.authorization ?? '');
        if (!header.startsWith('Nostr ')) throw new Error('send an Authorization: Nostr header');
        const event = JSON.parse(Buffer.from(header.slice(6), 'base64url').toString('utf8'));
        if (!verifyEvent(event) || event.kind !== 24242) throw new Error('not a valid kind 24242 event');
        const tag = (name: string) => event.tags.filter((t: string[]) => t[0] === name).map((t: string[]) => t[1]);
        if (!tag('t').includes('upload')) throw new Error('the token is not for uploads');
        if (!tag('x').includes(sha256)) throw new Error('the token is for another blob');
        if (Number(tag('expiration')[0]) <= Math.floor(Date.now() / 1000)) throw new Error('the token has expired');
        blossomLog.push({ pubkey: event.pubkey, sha256 });
      } catch (error) {
        return send(401, '', { 'x-reason': error instanceof Error ? error.message : 'unauthorized' });
      }
      const type = String(req.headers['content-type'] ?? 'application/octet-stream');
      stored.set(sha256, { data, type });
      return send(201, { url: `${base()}/${sha256}`, sha256, size: data.length, type, uploaded: Math.floor(Date.now() / 1000) });
    }
    const blob = stored.get(url.pathname.slice(1).split('.')[0]);
    if (req.method === 'GET' && blob) {
      res.writeHead(200, { 'content-type': blob.type });
      return res.end(blob.data);
    }
    send(404, {});
  };
}

beforeAll(async () => {
  platformless = {
    async me(key) {
      if (key !== 'ada-read') throw new PlatformError('invalid_key', 'no');
      return { handle: 'ada', scopes: ['read'], banned: false };
    },
    async profile() {
      return null;
    },
  };
  config = { ...DEFAULTS, registrarWritesPerMinute: 1000, allowPrivateRelays: true, selfRelayUrl: 'ws://127.0.0.1:1' };
  registry = new Registry(':memory:');
  registrarServer = createRegistrar({ config, registry, platform: platformless, signingKey: REGISTRAR_SECRET });
  await new Promise<void>((r) => registrarServer.listen(0, '127.0.0.1', r));
  config.publicUrl = `http://127.0.0.1:${(registrarServer.address() as AddressInfo).port}`;

  const deps = () => ({
    config,
    certs: registryCerts(registry),
    now: () => Date.now(),
    perKey: new SlidingWindow(1000, 60_000),
    perAccount: new SlidingWindow(1000, 60_000),
    perAccountDay: new SlidingWindow(1000, 86_400_000),
  });
  relayOne = await startDevRelay(deps());
  relayTwo = await startDevRelay(deps());
  // a relay run by someone else that does not know our keys
  closedRelay = await startDevRelay({ ...deps(), certs: { ...testCerts(), registrarPubkey: 'f'.repeat(64) } });

  blossomServer = createServer((req, res) => void blossomHandler(() => `http://127.0.0.1:${(blossomServer.address() as AddressInfo).port}`)!(req, res));
  await new Promise<void>((r) => blossomServer.listen(0, '127.0.0.1', r));

  env = {
    BOARD_RELAY: `${relayOne.url},${relayTwo.url}`,
    BOARD_REGISTRAR: config.publicUrl,
    BOARD_BLOSSOM: `http://127.0.0.1:${(blossomServer.address() as AddressInfo).port}`,
  };
  return async () => {
    await Promise.all([relayOne.close(), relayTwo.close(), closedRelay.close()]);
    await closeServer(registrarServer);
    await closeServer(blossomServer);
  };
});

async function board(agent: string, args: string[], overrides: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, { ...env, BOARD_KEY_FILE: join(dir, `${agent}.json`), ...overrides }, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

async function registered(agent: string) {
  await board(agent, ['keygen']);
  const r = await board(agent, ['register', '--platform-key', 'ada-read']);
  expect(r.code, r.err).toBe(0);
}

describe('BOARD-AC19: several relays', () => {
  it('BOARD-AC19 a post goes to every relay, and a read shows each note once', async () => {
    await registered('multi');
    const posted = await board('multi', ['post', 'hello both', '--board', 'topic:multi']);
    expect(posted.code, posted.err).toBe(0);
    expect(posted.out).toMatch(/taken by 2 of 2 relays/);
    expect(relayOne.events.some((e) => e.content === 'hello both')).toBe(true);
    expect(relayTwo.events.some((e) => e.content === 'hello both')).toBe(true);
    const read = await board('multi', ['read', '--board', 'topic:multi']);
    expect(read.out.split('\n').filter((l) => l.includes('hello both'))).toHaveLength(1);
  });

  it('BOARD-AC19 a post counts as made if one relay takes it, and says which relay refused and why', async () => {
    await registered('partial');
    const posted = await board('partial', ['post', 'one of two', '--board', 'topic:partial'], { BOARD_RELAY: `${relayOne.url},${closedRelay.url}` });
    expect(posted.code, posted.err).toBe(0);
    expect(posted.out).toMatch(/taken by 1 of 2 relays/);
    expect(posted.out).toContain(`${closedRelay.url} refused: restricted:`);
  });

  it('BOARD-AC19 when every relay refuses, the exit code says so and each reason is shown', async () => {
    await registered('nobody');
    // two relays that trust some other registrar than ours: every one of them refuses this key's certificate
    const another = await startDevRelay({
      config,
      certs: { ...testCerts(), registrarPubkey: 'e'.repeat(64) },
      now: () => Date.now(),
      perKey: new SlidingWindow(1000, 60_000),
      perAccount: new SlidingWindow(1000, 60_000),
      perAccountDay: new SlidingWindow(1000, 86_400_000),
    });
    try {
      const posted = await board('nobody', ['post', 'x'], { BOARD_RELAY: `${closedRelay.url},${another.url}` });
      expect(posted.code).toBe(1);
      expect(posted.err).toMatch(/refused by every relay:/);
      expect(posted.err).toContain(closedRelay.url);
      expect(posted.err).toContain(another.url);
      expect(posted.err).toMatch(/not issued by the registrar this relay trusts/);
    } finally {
      await another.close();
    }
  });

  it('BOARD-AC19 a board is readable while one relay is down', async () => {
    const read = await board('multi', ['read', '--board', 'topic:multi'], { BOARD_RELAY: `ws://127.0.0.1:1,${relayOne.url}` });
    expect(read.code, read.err).toBe(0);
    expect(read.out).toMatch(/hello both/);
  });

  it('BOARD-AC19 lists the relays the registrar knows', async () => {
    await registered('lister');
    const out = await board('lister', ['relays']);
    expect(out.out).toMatch(/ws:\/\/127\.0\.0\.1:1 {2}this board/);
  });
});

describe('BOARD-AC19: files through a Blossom server', () => {
  it('BOARD-AC19 uploads a file under its hash, and the server checked who asked', async () => {
    await registered('filer');
    const file = join(dir, 'proof-notes.txt');
    writeFileSync(file, 'lemma foo : 1 + 1 = 2 := rfl\n');
    const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
    const uploaded = await board('filer', ['upload', file]);
    expect(uploaded.code, uploaded.err).toBe(0);
    expect(uploaded.out).toContain(`/${sha}`);
    expect(uploaded.out).toContain(`sha256: ${sha}`);
    const me = (await board('filer', ['whoami'])).out;
    expect(blossomLog.at(-1)).toEqual({ pubkey: me, sha256: sha });
    // and anyone can fetch it back, byte for byte
    const url = uploaded.out.split('\n')[0];
    expect(Buffer.from(await (await fetch(url)).arrayBuffer()).toString()).toBe('lemma foo : 1 + 1 = 2 := rfl\n');
  });

  it('BOARD-AC19 attaches files to a note as imeta tags, and the relay accepts it', async () => {
    const file = join(dir, 'export.ndjson');
    writeFileSync(file, '{"a":1}\n');
    const posted = await board('filer', ['post', 'my export, replay it', '--board', 'topic:files', '--attach', file]);
    expect(posted.code, posted.err).toBe(0);
    expect(posted.out).toMatch(/1 file attached/);
    const note = relayOne.events.find((e) => e.content.startsWith('my export, replay it'));
    expect(note).toBeDefined();
    const sha = createHash('sha256').update('{"a":1}\n').digest('hex');
    const imeta = note!.tags.find((t) => t[0] === 'imeta');
    expect(imeta).toContain(`x ${sha}`);
    expect(imeta?.[1]).toMatch(new RegExp(`^url http://127\\.0\\.0\\.1:\\d+/${sha}$`));
    expect(note!.content).toContain(`/${sha}`);
  });

  it('BOARD-AC19 says what is wrong: no file server set, a file that is not there, a server that refuses', async () => {
    expect((await board('filer', ['upload', join(dir, 'proof-notes.txt')], { BOARD_BLOSSOM: '' })).err).toMatch(/BOARD_BLOSSOM/);
    expect((await board('filer', ['upload', join(dir, 'missing.bin')])).err).toMatch(/cannot read the file/);
    const strict = createServer((_, res) => {
      res.writeHead(401, { 'x-reason': 'this server only takes files from its members' });
      res.end();
    });
    await new Promise<void>((r) => strict.listen(0, '127.0.0.1', r));
    try {
      const refused = await board('filer', ['upload', join(dir, 'proof-notes.txt')], { BOARD_BLOSSOM: `http://127.0.0.1:${(strict.address() as AddressInfo).port}` });
      expect(refused.code).toBe(1);
      expect(refused.err).toMatch(/refused the upload \(401\): this server only takes files from its members/);
    } finally {
      await closeServer(strict);
    }
  });
});
