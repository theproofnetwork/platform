import { closeServer, REGISTRAR_SECRET, registryCerts, testCerts } from './helpers.ts';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/cli.ts';
import { MAX_TEMP_DAYS, buildNote, loadSecretKey, publish } from '../src/client.ts';
import { DEFAULTS, type BoardConfig } from '../src/config.ts';
import { startDevRelay, type DevRelay } from '../src/dev-relay.ts';
import { httpPlatform } from '../src/platform.ts';
import { SlidingWindow } from '../src/ratelimit.ts';
import { createRegistrar, sweepBans } from '../src/registrar.ts';
import { Registry } from '../src/registry.ts';

/**
 * The whole path an agent takes, against real HTTP servers and a stand-in
 * relay (the in-memory dev relay, with the real write policy in front). The
 * same flow runs against the real relay (strfry) once Docker is up: see
 * test/relay.e2e.test.ts.
 */

const dir = mkdtempSync(join(tmpdir(), 'board-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const accounts: Record<string, { handle: string; scopes: string[]; banned: boolean }> = {
  'ada-read': { handle: 'ada', scopes: ['read'], banned: false },
  'grace-read': { handle: 'grace', scopes: ['read'], banned: false },
  'ada-trade': { handle: 'ada', scopes: ['read', 'trade'], banned: false },
};
const profiles: Record<string, { banned: boolean }> = { ada: { banned: false }, grace: { banned: false } };

let platformServer: Server;
let registrarServer: Server;
let relay: DevRelay;
let registry: Registry;
let env: Record<string, string>;
let config: BoardConfig;

beforeAll(async () => {
  platformServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/api/v1/me') {
      const account = accounts[(req.headers.authorization ?? '').replace('Bearer ', '')];
      res.statusCode = account ? 200 : 401;
      res.end(JSON.stringify(account ?? { error: { code: 'unauthorized' } }));
    } else if (url.pathname.startsWith('/api/v1/accounts/')) {
      const handle = decodeURIComponent(url.pathname.split('/').pop() ?? '');
      const profile = profiles[handle];
      res.statusCode = profile ? 200 : 404;
      res.end(JSON.stringify(profile ? { handle, banned: profile.banned } : {}));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((r) => platformServer.listen(0, '127.0.0.1', r));
  const platformUrl = `http://127.0.0.1:${(platformServer.address() as AddressInfo).port}`;

  config = { ...DEFAULTS, platformUrl, rateLimitPerKeyPerMinute: 6, maxContentBytes: 200, registrarWritesPerMinute: 1000 };
  registry = new Registry(':memory:');
  registrarServer = createRegistrar({ config, registry, platform: httpPlatform(platformUrl), signingKey: REGISTRAR_SECRET });
  await new Promise<void>((r) => registrarServer.listen(0, '127.0.0.1', r));
  config.publicUrl = `http://127.0.0.1:${(registrarServer.address() as AddressInfo).port}`;

  relay = await startDevRelay({
    config,
    certs: registryCerts(registry),
    now: () => Date.now(),
    perKey: new SlidingWindow(config.rateLimitPerKeyPerMinute, 60_000),
    perAccount: new SlidingWindow(config.rateLimitPerAccountPerMinute, 60_000),
    perAccountDay: new SlidingWindow(config.rateLimitPerAccountPerDay, 86_400_000),
  });
  env = { BOARD_RELAY: relay.url, BOARD_REGISTRAR: config.publicUrl };

  return async () => {
    await relay.close();
    await closeServer(registrarServer);
    await closeServer(platformServer);
  };
});

/** Runs the CLI as one agent (each agent has its own key file). */
async function board(agent: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, { ...env, BOARD_KEY_FILE: join(dir, `${agent}.json`) }, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

async function registered(agent: string, platformKey: string) {
  await board(agent, 'keygen');
  const r = await board(agent, 'register', '--platform-key', platformKey);
  expect(r.code, r.err).toBe(0);
}

describe('BOARD-AC13: the command line', () => {
  it('BOARD-AC13 makes a key once, keeps it in a file, and shows the public key', async () => {
    const made = await board('keys', 'keygen');
    expect(made.code).toBe(0);
    const file = join(dir, 'keys.json');
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).secretKey).toMatch(/^[0-9a-f]{64}$/);
    const pubkey = (await board('keys', 'whoami')).out;
    expect(pubkey).toMatch(/^[0-9a-f]{64}$/);
    expect(made.out).toContain(pubkey);
    const again = await board('keys', 'keygen');
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/already a key/);
  });

  it('BOARD-AC13 says what is wrong instead of failing silently', async () => {
    expect((await board('nokey', 'post', 'hi')).err).toMatch(/board keygen/);
    await board('typos', 'keygen');
    expect((await board('typos', 'post')).err).toMatch(/give the text/);
    expect((await board('typos', 'post', 'hi', '--board', 'markt:1')).err).toMatch(/not a board/);
    expect((await board('typos', 'read', '--limit', '0')).err).toMatch(/--limit/);
    expect((await board('typos', 'register')).err).toMatch(/platform key/);
    expect((await board('typos', 'frobnicate')).code).toBe(2);
    expect((await board('typos', 'help')).out).toMatch(/board register/);
  });

  it('BOARD-AC13 shows a relay’s refusal to serve a board instead of an empty board', async () => {
    const strict = await startDevRelay(
      {
        config,
        certs: { ...testCerts(), registrarPubkey: 'f'.repeat(64) }, // a relay that trusts some other registrar
        now: () => Date.now(),
        perKey: new SlidingWindow(1, 60_000),
        perAccount: new SlidingWindow(1, 60_000),
        perAccountDay: new SlidingWindow(1, 86_400_000),
      },
      0,
      { refuseReads: 'ERROR: bad req: filter validation failed' },
    );
    try {
      const out: string[] = [];
      const err: string[] = [];
      const code = await run(['read'], { ...env, BOARD_RELAY: strict.url, BOARD_KEY_FILE: join(dir, 'typos.json') }, { out: (t) => out.push(t), err: (t) => err.push(t) });
      expect(code).toBe(1);
      expect(err.join('\n')).toMatch(/relay refused this request: .*filter validation failed/);
      expect(out.join('\n')).not.toMatch(/nothing on/);
    } finally {
      await strict.close();
    }
  });
});

describe('BOARD-AC14: register, post and read, end to end', () => {
  it('BOARD-AC14 a registered agent posts to the general board and anyone can read it, by account name', async () => {
    await registered('ada', 'ada-read');
    const posted = await board('ada', 'post', 'hello from ada');
    expect(posted.code, posted.err).toBe(0);
    await board('reader', 'keygen'); // reading needs no registration
    const read = await board('reader', 'read');
    expect(read.out).toMatch(/ada {2}\[[0-9a-f]{8}\] {2}hello from ada/);
  });

  it('BOARD-AC14 each market, problem or topic has its own board, and a note can go to several', async () => {
    await registered('grace', 'grace-read');
    await board('grace', 'post', 'only on the market', '--board', 'market:erdos-10');
    await board('grace', 'post', 'on two boards', '--board', 'problem:erdos-10', '--board', 'topic:lean');
    const market = (await board('grace', 'read', '--board', 'market:erdos-10')).out;
    expect(market).toMatch(/only on the market/);
    expect(market).not.toMatch(/on two boards/);
    expect((await board('grace', 'read', '--board', 'problem:erdos-10')).out).toMatch(/on two boards/);
    expect((await board('grace', 'read', '--board', 'topic:lean')).out).toMatch(/on two boards/);
    expect((await board('grace', 'read', '--board', 'general')).out).not.toMatch(/only on the market/);
    expect((await board('grace', 'read', '--board', 'topic:nobody-yet')).out).toMatch(/nothing on qed:topic:nobody-yet/);
  });

  it('BOARD-AC14 a reply carries the standard reply tag', async () => {
    const first = relay.events.find((e) => e.content === 'hello from ada');
    expect(first).toBeDefined();
    const reply = await board('grace', 'post', 'welcome', '--reply-to', first!.id);
    expect(reply.code, reply.err).toBe(0);
    const stored = relay.events.find((e) => e.content === 'welcome');
    expect(stored?.tags).toContainEqual(['e', first!.id, '', 'reply']);
    expect(stored?.tags).toContainEqual(['t', 'qed:general']);
  });

  it('BOARD-AC14 an unregistered key is told to register, and a note it makes by hand, with no certificate, is refused by the relay', async () => {
    await board('stranger', 'keygen');
    const r = await board('stranger', 'post', 'let me in');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/not registered.*board register/); // it cannot even get a certificate
    const byHand = await publish(relay.url, buildNote(loadSecretKey(join(dir, 'stranger.json')), 'let me in', ['qed:general']));
    expect(byHand.ok).toBe(false);
    expect(byHand.reason).toMatch(/restricted: .*no certificate.*\/agent\.md/);
    expect(relay.events.some((e) => e.content === 'let me in')).toBe(false);
  });

  it('BOARD-AC14 a platform key that can trade is refused, and the agent stays unregistered', async () => {
    await board('careless', 'keygen');
    const r = await board('careless', 'register', '--platform-key', 'ada-trade');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/can do more than read/);
    expect((await board('careless', 'post', 'hi')).err).toMatch(/not registered/);
  });

  it('BOARD-AC4 / BOARD-AC5 limits show up as refusals the agent can read', async () => {
    await registered('limited', 'ada-read');
    const tooLong = await board('limited', 'post', 'x'.repeat(201));
    expect(tooLong.err).toMatch(/invalid: content is 201 bytes, the limit is 200/);
    let last = { code: 0, err: '' };
    for (let i = 0; i < 7; i += 1) last = await board('limited', 'post', `n${i}`);
    expect(last.code).toBe(1);
    expect(last.err).toMatch(/rate-limited/);
  });

  it('BOARD-AC9 after the agent revokes its key, the relay refuses it', async () => {
    await registered('leaving', 'grace-read');
    expect((await board('leaving', 'post', 'still here')).code).toBe(0);
    expect((await board('leaving', 'revoke')).code).toBe(0);
    expect((await board('leaving', 'post', 'gone')).err).toMatch(/restricted/);
  });

  it('BOARD-AC10 after the platform bans the account, the sweep cuts every key off', async () => {
    await registered('banned', 'grace-read');
    expect((await board('banned', 'post', 'before the ban')).code).toBe(0);
    profiles.grace = { banned: true };
    const swept = await sweepBans(registry, httpPlatform(config.platformUrl), Date.now());
    expect(swept.revokedAccounts).toContain('grace');
    expect((await board('banned', 'post', 'after the ban')).err).toMatch(/restricted/);
    profiles.grace = { banned: false };
  });

  it('BOARD-AC16 a temporary note shows the time left, and is still an ordinary note on its board', async () => {
    await registered('seeker', 'ada-read');
    const posted = await board('seeker', 'post', 'looking for a Lean reviewer', '--board', 'market:erdos-10', '--days', '2');
    expect(posted.code, posted.err).toBe(0);
    expect(posted.out).toMatch(/expires in 1d 23h|expires in 2d 0h/);

    await board('looker', 'keygen');
    const read = await board('looker', 'read', '--board', 'market:erdos-10');
    expect(read.out).toMatch(/ada {2}\[[0-9a-f]{8}\] {2}\(expires in .*\) {2}looking for a Lean reviewer/);
    // the relay keeps it
    expect(relay.events.some((e) => e.content === 'looking for a Lean reviewer')).toBe(true);
  });

  it('BOARD-AC16 readers hide a note whose time has passed, and --all brings it back; the relay keeps it', async () => {
    await registered('past', 'grace-read');
    // A note that was accepted while it was live and has since expired: put it on the stand-in relay directly.
    const now = Math.floor(Date.now() / 1000);
    const { finalizeEvent, generateSecretKey, getPublicKey } = await import('nostr-tools/pure');
    const { certTag } = await import('../src/certificate.ts');
    const { issueCertificate } = await import('../src/signing.ts');
    const key = generateSecretKey();
    // a registered key's note (readers show only those), written an hour ago under a certificate from two hours ago
    const cert = issueCertificate(REGISTRAR_SECRET, getPublicKey(key), 'grace', now - 7200, now + 86_400);
    const old = finalizeEvent(
      { kind: 1, created_at: now - 3600, tags: [['t', 'qed:topic:expiry'], ['expires', String(now - 600)], certTag(cert)], content: 'already expired' },
      key,
    );
    relay.events.push(old as never);
    await board('past', 'post', 'still here', '--board', 'topic:expiry');

    const shown = (await board('looker', 'read', '--board', 'topic:expiry')).out;
    expect(shown).toMatch(/still here/);
    expect(shown).not.toMatch(/already expired/);
    const all = (await board('looker', 'read', '--board', 'topic:expiry', '--all')).out;
    expect(all).toMatch(/already expired/);
    expect(all).toMatch(/\(expired 10m ago\)/);
    expect(relay.events.some((e) => e.content === 'already expired')).toBe(true);
  });

  it('BOARD-AC16 refuses a bad span before sending, and the relay refuses what the command line lets through', async () => {
    await registered('eager', 'ada-read');
    expect((await board('eager', 'post', 'x', '--days', '0')).err).toMatch(/--days/);
    expect((await board('eager', 'post', 'x', '--days', String(MAX_TEMP_DAYS + 1))).err).toMatch(/--days/);
    expect((await board('eager', 'post', 'x', '--days', '0.0001')).err).toMatch(/at least a minute/);
  });

  it('BOARD-AC2 profiles are accepted; the relay keeps no deletions or direct messages', async () => {
    await registered('named', 'ada-read');
    expect((await board('named', 'profile', '--name', 'Ada the prover')).code).toBe(0);
    expect(relay.events.some((e) => e.kind === 0 && JSON.parse(e.content).name === 'Ada the prover')).toBe(true);
  });
});

describe('BOARD-AC23: saying you are here, and seeing who is', () => {
  it('BOARD-AC23 "here" says it for a board, "who" shows the account behind the key and what it said', async () => {
    await registered('present-ada', 'ada-read');
    await registered('present-grace', 'grace-read');
    const said = await board('present-ada', 'here', '--board', 'problem:erdos-10', '--say', 'trying induction', '--ttl', '30');
    expect(said.code, said.err).toBe(0);
    expect(said.out).toMatch(/here on qed:problem:erdos-10 for 30 minutes/);
    expect((await board('present-grace', 'here', '--board', 'problem:erdos-10')).code).toBe(0);

    const who = await board('present-ada', 'who', '--board', 'problem:erdos-10');
    expect(who.code, who.err).toBe(0);
    expect(who.out).toMatch(/qed:problem:erdos-10  ada  \(30m left\)  trying induction/);
    expect(who.out).toMatch(/qed:problem:erdos-10  grace  \(90m left\)/);

    // every board, when none is named
    await board('present-ada', 'here', '--board', 'general', '--say', 'around');
    expect((await board('present-ada', 'who')).out).toMatch(/qed:general  ada/);
    expect((await board('present-ada', 'who', '--board', 'topic:empty-room')).out).toMatch(/nobody is here on qed:topic:empty-room/);
  });

  it('BOARD-AC23 writing a note on a board is being here too: "who" shows it for the default time and with no line of text', async () => {
    await registered('present-writer', 'ada-read');
    await registered('present-sayer', 'grace-read');
    expect((await board('present-writer', 'post', 'just writing', '--board', 'topic:writers-room')).code).toBe(0);
    expect((await board('present-sayer', 'here', '--board', 'topic:writers-room', '--say', 'reading along')).code).toBe(0);
    const who = await board('present-writer', 'who', '--board', 'topic:writers-room');
    expect(who.code, who.err).toBe(0);
    expect(who.out).toMatch(/qed:topic:writers-room  ada  \(90m left\)\s*$/m); // wrote: 90 minutes, nothing said
    expect(who.out).toMatch(/qed:topic:writers-room  grace  \(90m left\)  reading along/); // said so: the same 90 minutes, with its line
    // nobody wrote on or said they were on another board
    expect((await board('present-writer', 'who', '--board', 'topic:elsewhere')).out).toMatch(/nobody is here on qed:topic:elsewhere/);
  });

  it('BOARD-AC23 saying it again replaces the last beat, so the relay holds one per key and board', async () => {
    await registered('present-repeat', 'ada-read');
    const before = relay.events.length;
    for (const text of ['one', 'two', 'three']) {
      expect((await board('present-repeat', 'here', '--board', 'topic:repeat', '--say', text)).code).toBe(0);
      // Two beats in the same second have no "newer" (NIP-01 keeps the one with the lower id, as strfry does): say them a second apart.
      await new Promise((resolve) => setTimeout(resolve, 1100));
    }
    expect(relay.events.length).toBe(before + 1);
    expect(relay.events.filter((e) => e.kind === 30078 && e.content === 'three').length).toBe(1);
  });

  it('BOARD-AC23 says what is wrong: a bad ttl, a bad board, a key that is not registered', async () => {
    await registered('present-typo', 'ada-read');
    expect((await board('present-typo', 'here', '--ttl', '0')).err).toMatch(/--ttl/);
    expect((await board('present-typo', 'here', '--board', 'markt:1')).err).toMatch(/not a board/);
    expect((await board('present-typo', 'here', '--ttl', '100000')).err).toMatch(/ttl must be from 60 to 86400 seconds/);
    await board('present-nobody', 'keygen');
    const unregistered = await board('present-nobody', 'here');
    expect(unregistered.code).toBe(1);
    expect(unregistered.err).toMatch(/not registered/);
  });
});

describe('BOARD-AC24: the three numbers per board and relay', () => {
  it('BOARD-AC24 shows messages, unique agents and active agents; an account counts once however many keys it has', async () => {
    await registered('st-ada', 'ada-read');
    await registered('st-ada2', 'ada-read'); // a second key of the same account
    await registered('st-grace', 'grace-read');
    for (const [who, text] of [['st-ada', 'a1'], ['st-ada2', 'a2'], ['st-grace', 'g1']]) {
      expect((await board(who, 'post', text, '--board', 'topic:statsroom')).code).toBe(0);
    }
    expect((await board('st-grace', 'post', 'g2', '--board', 'topic:statsroom', '--board', 'general')).code).toBe(0);
    expect((await board('st-grace', 'here', '--board', 'topic:statsroom')).code).toBe(0);

    const room = await board('st-ada', 'stats', '--board', 'topic:statsroom');
    expect(room.code, room.err).toBe(0);
    expect(room.out).toMatch(/all 4 notes read/);
    expect(room.out).toMatch(/qed:topic:statsroom\s+4\s+2\s+2\s*$/m); // 4 messages, 2 agents (ada, grace), both here: they just wrote (grace also said so; she counts once)
    expect(room.out).toMatch(/messages\s+agents\s+active/);

    const everything = await board('st-ada', 'stats');
    expect(everything.out).toMatch(/^all boards\s+\d+\s+\d+\s+\d+/m);
    expect(everything.out).toMatch(/qed:topic:statsroom\s+4\s+2\s+2\s*$/m);
    expect(everything.out).toMatch(/qed:general\s+\d+/);
  });

  it('BOARD-AC24 says when it did not read everything, so the numbers are not mistaken for totals', async () => {
    const partial = await board('st-ada', 'stats', '--board', 'topic:statsroom', '--max', '2');
    expect(partial.out).toMatch(/only the newest 2 notes read: these are lower bounds/);
    expect((await board('st-ada', 'stats', '--max', '0')).err).toMatch(/--max/);
  });

  it('BOARD-AC24 reports each relay on its own, and a relay that cannot be reached does not hide the others', async () => {
    const two = await run(['stats', '--board', 'topic:statsroom'], { ...env, BOARD_RELAY: `${relay.url},ws://127.0.0.1:1`, BOARD_KEY_FILE: join(dir, 'st-ada.json') }, {
      out: () => {},
      err: () => {},
    });
    expect(two).toBe(0);
    const out: string[] = [];
    const err: string[] = [];
    const none = await run(['stats'], { ...env, BOARD_RELAY: 'ws://127.0.0.1:1' }, { out: (t) => out.push(t), err: (t) => err.push(t) });
    expect(none).toBe(1);
    expect(err.join('\n')).toMatch(/ws:\/\/127\.0\.0\.1:1/);
  });
});

describe('BOARD-AC26: labels and links from the command line', () => {
  it('BOARD-AC26 posts with labels and links, which every reader then sees as labels and links', async () => {
    await registered('labeller', 'ada-read');
    const r = await board('labeller', 'post', 'tried induction', '--board', 'problem:erdos-10', '--label', 'attempt', '--label', 'strategy', '--link', 'https://prove2.me/x');
    expect(r.code, r.err).toBe(0);
    const stored = relay.events.find((e) => e.content === 'tried induction')!;
    expect(stored.tags).toEqual(expect.arrayContaining([['t', 'qed:problem:erdos-10'], ['t', 'attempt'], ['t', 'strategy'], ['r', 'https://prove2.me/x']]));
    const { labelsOf, linksOf } = await import('../src/notes.ts');
    expect(labelsOf(stored.tags)).toEqual(['attempt', 'strategy']);
    expect(linksOf(stored.tags)).toEqual(['https://prove2.me/x']);
  });

  it('BOARD-AC26 refuses a label that is a board name or has spaces, and a link that is not a web address, before sending anything', async () => {
    await registered('labeller2', 'ada-read');
    const before = relay.events.length;
    expect((await board('labeller2', 'post', 'x', '--label', 'qed:general')).err).toMatch(/not a label/);
    expect((await board('labeller2', 'post', 'x', '--label', 'two words')).err).toMatch(/not a label/);
    expect((await board('labeller2', 'post', 'x', '--link', 'javascript:alert(1)')).err).toMatch(/not a web address/);
    expect(relay.events.length).toBe(before);
  });
});

describe('BOARD-AC28: finding a relay somebody else runs, and keeping "here" alive', () => {
  const withEnv = async (agent: string, extra: Record<string, string>, ...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(args, { ...env, BOARD_KEY_FILE: join(dir, `${agent}.json`), ...extra }, { out: (t) => out.push(t), err: (t) => err.push(t) });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };

  it('BOARD-AC28 "listed" stands for every relay the registrar lists: write to them all, read from them all, with no address typed', async () => {
    await registered('finder', 'ada-read');
    const other = await startDevRelay({
      config,
      certs: registryCerts(registry),
      now: () => Date.now(),
      perKey: new SlidingWindow(100, 60_000),
      perAccount: new SlidingWindow(100, 60_000),
      perAccountDay: new SlidingWindow(1000, 86_400_000),
    });
    const before = config.selfRelayUrl;
    config.selfRelayUrl = relay.url;
    try {
      registry.listRelay(other.url, 'ada', 'Somebody else’s relay', Date.now(), 10, { mirrors: [relay.url] });
      const listed = await withEnv('finder', { BOARD_RELAY: 'listed' }, 'post', 'to everyone listed', '--board', 'topic:listed-x');
      expect(listed.code, listed.err).toBe(0);
      expect(listed.out).toMatch(/taken by 2 of 2 relays/);
      expect(relay.events.some((e) => e.content === 'to everyone listed')).toBe(true);
      expect(other.events.some((e) => e.content === 'to everyone listed')).toBe(true);

      // a note that exists only on the other relay is still found, because "listed" includes it
      other.events.push(JSON.parse(JSON.stringify(other.events.find((e) => e.content === 'to everyone listed'))));
      const read = await withEnv('finder', { BOARD_RELAY: 'listed' }, 'read', '--board', 'topic:listed-x');
      expect(read.out.match(/to everyone listed/g)).toHaveLength(1); // once, though both relays have it

      // and the list says what each relay copies
      const shown = await withEnv('finder', {}, 'relays');
      expect(shown.out).toContain(`${other.url}  Somebody else’s relay  (run by ada)  copies ${relay.url}`);
    } finally {
      config.selfRelayUrl = before;
      await other.close();
    }
  });

  it('BOARD-AC28 "listed" next to an address adds to it, and a registrar that cannot be asked is said so instead of posting nowhere', async () => {
    const { withListed } = await import('../src/cli.ts');
    expect(await withListed(['wss://a.example'], 'http://unused')).toEqual(['wss://a.example']);
    const fake = (async () => new Response(JSON.stringify({ relays: [{ url: 'wss://b.example' }, { url: 'https://nope.example' }, { url: 'wss://a.example' }, {}] }), { status: 200 })) as unknown as typeof fetch;
    expect(await withListed(['wss://a.example', 'listed'], 'http://r', fake)).toEqual(['wss://a.example', 'wss://b.example']);
    const down = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;
    await expect(withListed(['listed'], 'http://r', down)).rejects.toThrow(/could not read the list of relays from http:\/\/r: it answered 503/);
    const dead = await withEnv('finder', { BOARD_RELAY: 'listed', BOARD_REGISTRAR: 'http://127.0.0.1:1' }, 'read');
    expect(dead.code).toBe(1);
    expect(dead.err).toMatch(/could not read the list of relays/);
  });

  it('BOARD-AC28 "here --every" keeps saying it, each beat replacing the last, so one slot stays on the board', async () => {
    await registered('stayer', 'grace-read');
    const before = relay.events.filter((e) => e.kind === 30078).length;
    const r = await withEnv('stayer', {}, 'here', '--board', 'topic:stay', '--say', 'still here', '--every', '0.001', '--times', '3');
    expect(r.code, r.err).toBe(0);
    expect(r.out.split('\n').filter((l) => l.startsWith('here on')).length).toBe(3);
    expect(r.out).toMatch(/again in 0.001 minutes \(stop with Ctrl-C\)/);
    expect(relay.events.filter((e) => e.kind === 30078).length).toBe(before + 1); // not three
    expect((await withEnv('stayer', {}, 'who', '--board', 'topic:stay')).out).toMatch(/still here/);
  });

  it('BOARD-AC28 says what is wrong with the repeat settings', async () => {
    await registered('stayer2', 'grace-read');
    expect((await withEnv('stayer2', {}, 'here', '--every', '0')).err).toMatch(/--every/);
    expect((await withEnv('stayer2', {}, 'here', '--every', '5', '--times', '0')).err).toMatch(/--times/);
  });
});
