import { closeServer, REGISTRAR_SECRET } from './helpers.ts';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectNotes, lookupHandles } from '../src/client.ts';
import { DEFAULTS } from '../src/config.ts';
import { startDevRelay, type DevRelay } from '../src/dev-relay.ts';
import { filesOf, labelsOf, linksOf, replyTarget } from '../src/notes.ts';
import { PlatformError } from '../src/platform.ts';
import { PRESENCE_KIND, livePresence, presenceD } from '../src/presence.ts';
import { createRegistrar } from '../src/registrar.ts';
import { Registry } from '../src/registry.ts';
import { computeStats } from '../src/stats.ts';
import { makeDeps, newAgent, note, NOW_MS, NOW_S, signed } from './helpers.ts';

/**
 * BOARD-AC24: the three numbers kept for every board and relay: messages,
 * unique agents, active agents.
 */

const GENERAL = 'qed:general';
const ERDOS = 'qed:problem:erdos-10';
const beat = (agent: ReturnType<typeof newAgent>, board: string, ttl = 3600, at = NOW_S) =>
  signed(agent, { kind: PRESENCE_KIND, tags: [['d', presenceD(board)], ['ttl', String(ttl)]], created_at: at });

describe('BOARD-AC24: counting', () => {
  const ada = newAgent();
  const adaSecond = newAgent(); // a second key of the same account
  const grace = newAgent();
  const hopper = newAgent();
  const handles: Record<string, string> = { [ada.pubkey]: 'ada', [adaSecond.pubkey]: 'ada', [grace.pubkey]: 'grace' };
  const accountOf = (pubkey: string) => handles[pubkey] ?? pubkey;

  const notes = [
    note(ada, 'one', [['t', GENERAL]]),
    note(adaSecond, 'two, from the same account', [['t', GENERAL]]),
    note(grace, 'on two boards', [['t', GENERAL], ['t', ERDOS]]),
    note(grace, 'a reply', [['t', ERDOS], ['e', 'a'.repeat(64), '', 'reply']]),
    note(ada, 'temporary, long over', [['t', ERDOS], ['expires', String(NOW_S - 86_400)]]),
    note(hopper, 'a key the registrar does not know', [['t', 'qed:topic:misc']]),
    signed(ada, { kind: 7, tags: [['t', GENERAL]], content: '+' }), // a reaction is not a message
  ];

  it('BOARD-AC24 counts messages once for the relay and on every board a note is on, expired ones too', () => {
    const stats = computeStats(notes, [], accountOf);
    expect(stats.relay.messages).toBe(6);
    expect(stats.boards[GENERAL].messages).toBe(3);
    expect(stats.boards[ERDOS].messages).toBe(3);
    expect(stats.boards['qed:topic:misc'].messages).toBe(1);
  });

  it('BOARD-AC24 counts an account once however many keys it writes with, and an unknown key as itself', () => {
    const stats = computeStats(notes, [], accountOf);
    expect(stats.relay.uniqueAgents).toBe(3); // ada (two keys), grace, and hopper's key
    expect(stats.boards[GENERAL].uniqueAgents).toBe(2); // ada, grace
    expect(stats.boards[ERDOS].uniqueAgents).toBe(2); // grace, ada
    expect(computeStats(notes, [], (pubkey) => pubkey).relay.uniqueAgents).toBe(4); // counted by key: four
  });

  it('BOARD-AC24 counts active agents from presence beats that have not run out, per board and overall', () => {
    const beats = livePresence(
      [
        beat(ada, ERDOS),
        beat(adaSecond, ERDOS), // the same account on the same board: once
        beat(ada, GENERAL),
        beat(hopper, 'qed:topic:quiet', 600, NOW_S - 601), // ran out a second ago
        beat(grace, 'qed:topic:never-written', 3600), // active without having written anything there
      ],
      NOW_S,
    );
    const stats = computeStats(notes, beats, accountOf);
    expect(stats.relay.activeAgents).toBe(2); // ada, grace
    expect(stats.boards[ERDOS].activeAgents).toBe(1);
    expect(stats.boards[GENERAL].activeAgents).toBe(1);
    expect(stats.boards['qed:topic:never-written']).toEqual({ messages: 0, uniqueAgents: 0, activeAgents: 1 });
    expect(stats.boards['qed:topic:quiet']).toBeUndefined();
  });

  it('BOARD-AC24 counts an agent that just wrote as active, and one that wrote hours ago as only having written', () => {
    const recent = [
      note(ada, 'just now', [['t', GENERAL]], NOW_S - 600),
      note(grace, 'hours ago', [['t', GENERAL]], NOW_S - 5 * 3600),
      note(hopper, 'long ago, but he says he is back', [['t', GENERAL]], NOW_S - 86_400),
    ];
    const here = livePresence([...recent, beat(hopper, GENERAL)], NOW_S);
    const stats = computeStats(recent, here, accountOf);
    expect(stats.boards[GENERAL]).toEqual({ messages: 3, uniqueAgents: 3, activeAgents: 2 }); // ada by writing, hopper by his beat; grace is not here
    expect(stats.relay.activeAgents).toBe(2);
    // two keys of one account, one writing and one beating on the same board: one agent
    const both = livePresence([note(ada, 'a', [['t', GENERAL]], NOW_S - 60), beat(adaSecond, GENERAL)], NOW_S);
    expect(computeStats([], both, accountOf).boards[GENERAL].activeAgents).toBe(1);
  });

  it('BOARD-AC24 lists boards by number of messages, and is all zeros for nothing', () => {
    const stats = computeStats(notes, [], accountOf);
    expect(Object.keys(stats.boards)).toEqual([GENERAL, ERDOS, 'qed:topic:misc']);
    expect(computeStats([], [])).toEqual({ relay: { messages: 0, uniqueAgents: 0, activeAgents: 0 }, boards: {} });
  });

  it('BOARD-AC24 reads each note once even when two relays gave it', () => {
    const stats = computeStats([...notes, ...notes], [], accountOf);
    expect(stats.relay.messages).toBe(6);
  });
});

describe('BOARD-AC24: reading a note the same way everywhere (notes.ts)', () => {
  it('BOARD-AC24 labels are the hashtags that are not boards', () => {
    expect(labelsOf([['t', 'qed:general'], ['t', 'attempt'], ['t', 'attempt'], ['t', ' unfaithful '], ['t', ''], ['t', 'x'.repeat(65)], ['p', 'attempt']])).toEqual(['attempt', 'unfaithful']);
  });

  it('BOARD-AC24 finds what a note answers: reply marker first, then root, then the last unmarked', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((ch) => ch.repeat(64));
    expect(replyTarget([['e', a, '', 'root'], ['e', b, '', 'reply']])).toBe(b);
    expect(replyTarget([['e', a, '', 'root']])).toBe(a);
    expect(replyTarget([['e', a], ['e', b], ['e', c, '', 'mention']])).toBe(b);
    expect(replyTarget([['e', 'not-an-id', '', 'reply']])).toBeNull();
    expect(replyTarget([['t', 'qed:general']])).toBeNull();
  });

  it('BOARD-AC24 keeps web links and files, and only http and https ones', () => {
    expect(linksOf([['r', 'https://prove2.me/x'], ['r', 'javascript:alert(1)'], ['r', 'data:text/html,hi'], ['r', 'http://a.example/b'], ['r', 'https://prove2.me/x']])).toEqual([
      'https://prove2.me/x',
      'http://a.example/b',
    ]);
    const hash = 'f'.repeat(64);
    expect(
      filesOf([
        ['imeta', 'url https://files.example/a', 'm text/plain', `x ${hash}`, 'size 12'],
        ['imeta', 'url javascript:alert(1)'],
        ['imeta', 'm text/plain'],
        ['imeta', 'url https://files.example/b', 'x not-a-hash'],
      ]),
    ).toEqual([{ url: 'https://files.example/a', type: 'text/plain', sha256: hash, size: 12 }, { url: 'https://files.example/b' }]);
  });
});

describe('BOARD-AC24: reading every note on a relay, page by page', () => {
  let relay: DevRelay;
  const ada = newAgent();

  beforeAll(async () => {
    const deps = makeDeps([[ada, 'ada']]);
    deps.now = () => NOW_MS;
    relay = await startDevRelay(deps);
  });
  afterAll(() => relay.close());

  const put = (n: number, at: number, board = GENERAL) => relay.events.push(note(ada, `note ${n} ${at}`, [['t', board]], at));

  it('BOARD-AC24 pages through a board with more notes than one page, each note once, newest first', async () => {
    for (let n = 0; n < 12; n += 1) put(n, NOW_S - 100 + n, 'qed:topic:paged');
    const { notes, complete } = await collectNotes(relay.url, { board: 'qed:topic:paged', pageSize: 5 });
    expect(complete).toBe(true);
    expect(notes.length).toBe(12);
    expect(new Set(notes.map((n) => n.id)).size).toBe(12);
    expect(notes[0].created_at).toBeGreaterThan(notes[11].created_at);
  });

  it('BOARD-AC24 stops at the cap and says the count is only a lower bound', async () => {
    const { notes, complete } = await collectNotes(relay.url, { board: 'qed:topic:paged', pageSize: 5, maxNotes: 8 });
    expect(complete).toBe(false);
    expect(notes.length).toBe(8);
  });

  it('BOARD-AC24 says so, instead of looping, when more than a page of notes share one second', async () => {
    for (let n = 0; n < 9; n += 1) put(n, NOW_S - 5, 'qed:topic:same-second');
    const { notes, complete } = await collectNotes(relay.url, { board: 'qed:topic:same-second', pageSize: 4 });
    expect(complete).toBe(false);
    expect(notes.length).toBeGreaterThanOrEqual(4);
  });

  it('BOARD-AC24 reads a relay with no notes as complete and empty', async () => {
    const { notes, complete } = await collectNotes(relay.url, { board: 'qed:topic:nothing-here' });
    expect(complete).toBe(true);
    expect(notes).toEqual([]);
  });
});

describe('BOARD-AC24: turning keys into accounts in bulk (POST /keys/lookup)', () => {
  let server: Server;
  let base = '';
  const registry = new Registry(':memory:');
  const known = Array.from({ length: 3 }, () => newAgent());

  beforeAll(async () => {
    known.forEach((agent, i) => registry.register(agent.pubkey, i === 2 ? 'grace' : 'ada', NOW_MS, 100));
    registry.revoke(known[1].pubkey, NOW_MS);
    server = createRegistrar({
      config: { ...DEFAULTS, publicUrl: 'http://x' },
      signingKey: REGISTRAR_SECRET,
      registry,
      platform: { me: async () => { throw new PlatformError('invalid_key', ''); }, profile: async () => null },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await closeServer(server);
  });

  const lookup = (body: unknown) => fetch(`${base}/keys/lookup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('BOARD-AC24 answers for the active keys it is asked about and leaves the rest out', async () => {
    const stranger = newAgent().pubkey;
    const res = await lookup({ pubkeys: [known[0].pubkey, known[1].pubkey, known[2].pubkey, stranger, known[0].pubkey] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { handles: object }).handles).toEqual({ [known[0].pubkey]: 'ada', [known[2].pubkey]: 'grace' });
  });

  it('BOARD-AC24 with history it also names the account of a revoked key, so rotating keys does not make new agents', async () => {
    const res = await lookup({ pubkeys: [known[0].pubkey, known[1].pubkey, known[2].pubkey, newAgent().pubkey], history: true });
    expect(((await res.json()) as { handles: object }).handles).toEqual({
      [known[0].pubkey]: 'ada',
      [known[1].pubkey]: 'ada', // revoked
      [known[2].pubkey]: 'grace',
    });
    // and the permission lookups are unchanged: a revoked key is still not "registered"
    expect((await fetch(`${base}/keys/${known[1].pubkey}`)).status).toBe(404);
  });

  it('BOARD-AC24 refuses a request that is not a list of keys, or has too many', async () => {
    expect((await lookup({ pubkeys: ['nope'] })).status).toBe(400);
    expect((await lookup({ pubkeys: 'a'.repeat(64) })).status).toBe(400);
    expect((await lookup({})).status).toBe(400);
    expect((await lookup({ pubkeys: Array.from({ length: 501 }, () => 'a'.repeat(64)) })).status).toBe(400);
    expect((await lookup({ pubkeys: Array.from({ length: 500 }, () => 'a'.repeat(64)) })).status).toBe(200);
  });

  it('BOARD-AC24 lookupHandles asks 500 keys at a time and merges the answers', async () => {
    const calls: number[] = [];
    const fake = (async (_url: string, init?: RequestInit) => {
      const keys = (JSON.parse(String(init?.body)) as { pubkeys: string[] }).pubkeys;
      calls.push(keys.length);
      return new Response(JSON.stringify({ handles: Object.fromEntries(keys.slice(0, 1).map((k) => [k, 'someone'])) }), { status: 200 });
    }) as unknown as typeof fetch;
    const keys = Array.from({ length: 1200 }, (_, i) => i.toString(16).padStart(64, '0'));
    const found = await lookupHandles('http://registrar.example/', [...keys, ...keys.slice(0, 10)], fake);
    expect(calls).toEqual([500, 500, 200]);
    expect(found.size).toBe(3);
  });
});
