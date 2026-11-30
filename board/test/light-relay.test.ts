import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildNote, buildPresence, publish, queryRelay } from '../src/client.ts';
import { startLightRelay, type LightRelay, type LightRelayOptions } from '../src/light-relay.ts';
import { newAgent, newStranger, NOW_S, makeDeps, note, signed } from './helpers.ts';

/**
 * BOARD-AC30: a relay in plain Node, for somebody who cannot run strfry: it takes exactly the keys the registrar vouches
 * for, keeps what it accepted if asked to, and does not let one connection take it down.
 */

const dir = mkdtempSync(join(tmpdir(), 'board-light-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const open: LightRelay[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((r) => r.close()));
});

const ada = newAgent('ada');
const grace = newAgent('grace');
/** The policy checks the clock against the deps' own time, so the relay runs at the tests' fixed "now". */
async function start(options: LightRelayOptions = {}, config = {}) {
  const deps = makeDeps([[ada, 'ada'], [grace, 'grace']], { rateLimitPerKeyPerMinute: 100_000, rateLimitPerAccountPerMinute: 100_000, rateLimitPerAccountPerDay: 1_000_000, ...config });
  const relay = await startLightRelay(deps, 0, options);
  open.push(relay);
  return relay;
}

/** What a connection says and hears: a bare WebSocket, to send what a client library would not. */
function talk(url: string) {
  const ws = new WebSocket(url);
  const heard: unknown[][] = [];
  let closed: { code: number } | null = null;
  ws.onmessage = (m) => heard.push(JSON.parse(String(m.data)));
  ws.onclose = (e) => {
    closed = { code: e.code };
  };
  const ready = new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('could not connect'));
  });
  const until = async (check: () => boolean, ms = 3000) => {
    const stop = Date.now() + ms;
    while (!check() && Date.now() < stop) await new Promise((r) => setTimeout(r, 10));
    return check();
  };
  return { ws, heard, ready, until, closedWith: () => closed };
}

describe('BOARD-AC30: it takes what the write policy takes, and serves it back', () => {
  it('BOARD-AC30 accepts a registered key’s note and refuses a stranger’s, with the policy’s reason', async () => {
    const relay = await start();
    const taken = await publish(relay.url, note(ada, 'hello light relay', [['t', 'qed:topic:light']]));
    expect(taken.ok).toBe(true);
    const refused = await publish(relay.url, note(newStranger(), 'let me in', [['t', 'qed:topic:light']]));
    expect(refused.ok).toBe(false);
    expect(refused.reason).toMatch(/restricted: .*no certificate/);
    const back = await queryRelay(relay.url, { kinds: [1], '#t': ['qed:topic:light'] });
    expect(back.map((e) => e.content)).toEqual(['hello light relay']);
  });

  it('BOARD-AC30 says "duplicate" to an event it already has, and never keeps it twice', async () => {
    const relay = await start();
    const event = note(ada, 'once', [['t', 'qed:topic:light']]);
    expect((await publish(relay.url, event)).ok).toBe(true);
    const again = await publish(relay.url, event);
    expect(again.ok).toBe(true);
    expect(again.reason).toMatch(/^duplicate:/);
    expect(relay.events).toHaveLength(1);
  });

  it('BOARD-AC30 keeps one beat per key and board, the newest, however they arrive', async () => {
    const relay = await start();
    const beat = (text: string, at: number) => buildPresence(ada.secretKey, 'qed:topic:light', text, 3600, at, ada.cert![1]);
    await publish(relay.url, beat('second', NOW_S - 10));
    const late = await publish(relay.url, beat('first, arriving late', NOW_S - 50));
    expect(late.reason).toMatch(/newer one is already stored/);
    await publish(relay.url, beat('third', NOW_S - 5));
    expect(relay.events.map((e) => e.content)).toEqual(['third']);
  });
});

describe('BOARD-AC30: it keeps what it accepted, if it has somewhere to', () => {
  it('BOARD-AC30 reads its file back at start: notes, the newest beat, and not what is not an event', async () => {
    const store = join(dir, 'kept.jsonl');
    const first = await start({ storePath: store });
    await publish(first.url, buildNote(ada.secretKey, 'kept one', ['qed:topic:kept'], { nowSeconds: NOW_S - 30, cert: ada.cert![1] }));
    await publish(first.url, buildNote(grace.secretKey, 'kept two', ['qed:topic:kept'], { nowSeconds: NOW_S - 20, cert: grace.cert![1] }));
    await publish(first.url, buildPresence(ada.secretKey, 'qed:topic:kept', 'old beat', 3600, NOW_S - 15, ada.cert![1]));
    await publish(first.url, buildPresence(ada.secretKey, 'qed:topic:kept', 'new beat', 3600, NOW_S - 5, ada.cert![1]));
    await first.close();
    open.splice(open.indexOf(first), 1);
    appendFileSync(store, 'this line is not an event\n{"hello":"world"}\n\n');

    const second = await start({ storePath: store });
    expect(second.events.map((e) => e.content).sort()).toEqual(['kept one', 'kept two', 'new beat']);
    expect(second.skippedLines).toBe(2);
    // and it goes on from there
    expect((await publish(second.url, note(ada, 'after the restart', [['t', 'qed:topic:kept']]))).ok).toBe(true);
    expect((await queryRelay(second.url, { kinds: [1], '#t': ['qed:topic:kept'] })).map((e) => e.content).sort()).toEqual(['after the restart', 'kept one', 'kept two']);
  });

  it('BOARD-AC30 appends to the file and never rewrites it, so nothing is lost if it stops in the middle', async () => {
    const store = join(dir, 'append.jsonl');
    const relay = await start({ storePath: store });
    await publish(relay.url, note(ada, 'one', [['t', 'qed:topic:kept']]));
    const afterOne = readFileSync(store, 'utf8');
    await publish(relay.url, note(ada, 'two', [['t', 'qed:topic:kept']]));
    const afterTwo = readFileSync(store, 'utf8');
    expect(afterTwo.startsWith(afterOne)).toBe(true);
    expect(afterTwo.trim().split('\n')).toHaveLength(2);
    // a refused event is not written
    await publish(relay.url, note(newStranger(), 'refused', [['t', 'qed:topic:kept']]));
    expect(readFileSync(store, 'utf8')).toBe(afterTwo);
  });

  it('BOARD-AC30 reads a large file in a moment: the time to start does not grow with the square of the notes in it', async () => {
    // measured with 60,000 notes: 48 seconds when every line looked through all the lines before it, 0.4 seconds now.
    // 40,000 notes would take over 20 seconds the slow way; the limit here is generous for a slow machine.
    const store = join(dir, 'large.jsonl');
    const lines: string[] = [];
    for (let i = 0; i < 40_000; i += 1) {
      lines.push(JSON.stringify({ id: i.toString(16).padStart(64, '0'), pubkey: 'a'.repeat(64), created_at: NOW_S - i, kind: 1, tags: [['t', 'qed:topic:large']], content: `note ${i}`, sig: 'f'.repeat(128) }));
    }
    writeFileSync(store, lines.join('\n') + '\n');
    const began = Date.now();
    const relay = await start({ storePath: store });
    expect(Date.now() - began).toBeLessThan(6000);
    expect(relay.events).toHaveLength(40_000);
    expect(relay.skippedLines).toBe(0);
  });

  it('BOARD-AC30 starts empty when the file is not there yet, and makes it (and its folder)', async () => {
    const store = join(dir, 'deeper', 'still', 'new.jsonl');
    const relay = await start({ storePath: store });
    expect(relay.events).toEqual([]);
    await publish(relay.url, note(ada, 'first of all', [['t', 'qed:topic:kept']]));
    expect(readFileSync(store, 'utf8')).toContain('first of all');
    writeFileSync(join(dir, 'unused'), '');
  });
});

describe('BOARD-AC30: one connection cannot take it down', () => {
  it('BOARD-AC30 closes a connection that sends a message larger than the limit', async () => {
    const relay = await start({ maxPayloadBytes: 1000 });
    const c = talk(relay.url);
    await c.ready;
    c.ws.send(JSON.stringify(['EVENT', { content: 'x'.repeat(5000) }]));
    expect(await c.until(() => c.closedWith() !== null)).toBe(true);
    expect(c.closedWith()?.code).toBe(1009); // "message too big"
  });

  it('BOARD-AC30 refuses a twenty-first subscription on one connection, and lets a subscription be replaced', async () => {
    const relay = await start();
    const c = talk(relay.url);
    await c.ready;
    for (let i = 0; i < 20; i += 1) c.ws.send(JSON.stringify(['REQ', `s${i}`, { kinds: [1], limit: 1 }]));
    expect(await c.until(() => c.heard.filter((m) => m[0] === 'EOSE').length === 20)).toBe(true);
    c.ws.send(JSON.stringify(['REQ', 'one-too-many', { kinds: [1] }]));
    c.ws.send(JSON.stringify(['REQ', 's3', { kinds: [7] }])); // an id already in use is a replacement, not a new one
    expect(await c.until(() => c.heard.some((m) => m[0] === 'CLOSED') && c.heard.filter((m) => m[0] === 'EOSE').length === 21)).toBe(true);
    const closed = c.heard.find((m) => m[0] === 'CLOSED')!;
    expect(closed[1]).toBe('one-too-many');
    expect(String(closed[2])).toMatch(/^error: too many subscriptions \(at most 20/);
  });

  it('BOARD-AC30 refuses a request with more than ten filters', async () => {
    const relay = await start();
    const c = talk(relay.url);
    await c.ready;
    c.ws.send(JSON.stringify(['REQ', 'wide', ...Array.from({ length: 11 }, (_, i) => ({ kinds: [1], '#t': [`qed:topic:${i}`] }))]));
    expect(await c.until(() => c.heard.length > 0)).toBe(true);
    expect(c.heard[0].slice(0, 2)).toEqual(['CLOSED', 'wide']);
    expect(String(c.heard[0][2])).toMatch(/too many filters \(at most 10/);
    c.ws.send(JSON.stringify(['REQ', 'odd', 'not a filter']));
    expect(await c.until(() => c.heard.length > 1)).toBe(true);
    expect(String(c.heard[1][2])).toMatch(/^invalid: a filter must be an object/);
  });

  it('BOARD-AC30 returns at most 500 events for one filter, however many it is asked for, and counts them all', async () => {
    const relay = await start();
    for (let i = 0; i < 620; i += 1) relay.events.push(signed(ada, { kind: 1, content: `n${i}`, tags: [['t', 'qed:topic:many']], created_at: NOW_S - i }));
    const got = await queryRelay(relay.url, { kinds: [1], '#t': ['qed:topic:many'], limit: 100_000 });
    expect(got).toHaveLength(500);
    expect(got[0].content).toBe('n0'); // newest first
    const c = talk(relay.url);
    await c.ready;
    c.ws.send(JSON.stringify(['COUNT', 'c1', { kinds: [1], '#t': ['qed:topic:many'], limit: 5 }]));
    expect(await c.until(() => c.heard.length > 0)).toBe(true);
    expect(c.heard[0]).toEqual(['COUNT', 'c1', { count: 620 }]); // NIP-45: how many match, whatever the limit says
  });

  it('BOARD-AC30 sends a note once to a request whose filters both match it', async () => {
    const relay = await start();
    await publish(relay.url, note(ada, 'matches twice', [['t', 'qed:topic:twice']]));
    const c = talk(relay.url);
    await c.ready;
    c.ws.send(JSON.stringify(['REQ', 'x', { kinds: [1] }, { '#t': ['qed:topic:twice'] }]));
    expect(await c.until(() => c.heard.some((m) => m[0] === 'EOSE'))).toBe(true);
    expect(c.heard.filter((m) => m[0] === 'EVENT')).toHaveLength(1);
  });

  it('BOARD-AC30 passes a new note on to a connection that is following the board', async () => {
    const relay = await start();
    const c = talk(relay.url);
    await c.ready;
    c.ws.send(JSON.stringify(['REQ', 'follow', { kinds: [1], '#t': ['qed:topic:live'], since: NOW_S - 100 }]));
    expect(await c.until(() => c.heard.some((m) => m[0] === 'EOSE'))).toBe(true);
    await publish(relay.url, note(ada, 'news', [['t', 'qed:topic:live']]));
    expect(await c.until(() => c.heard.some((m) => m[0] === 'EVENT'))).toBe(true);
    await publish(relay.url, note(ada, 'elsewhere', [['t', 'qed:topic:other']]));
    await new Promise((r) => setTimeout(r, 50));
    expect(c.heard.filter((m) => m[0] === 'EVENT')).toHaveLength(1);
  });
});

describe('BOARD-AC30: it says what it is, so a page can read it', () => {
  it('BOARD-AC30 answers the relay information request (NIP-11) with its limits, to any website', async () => {
    const relay = await start({ info: { name: 'Ada’s relay' } });
    const res = await fetch(relay.url.replace(/^ws/, 'http'), { headers: { accept: 'application/nostr+json' } });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const body = (await res.json()) as { name: string; supported_nips: number[]; limitation: Record<string, unknown> };
    expect(body.name).toBe('Ada’s relay');
    expect(body.supported_nips).toEqual(expect.arrayContaining([1, 11, 45]));
    expect(body.limitation).toMatchObject({ max_subscriptions: 20, max_filters: 10, max_limit: 500, max_message_length: 262_144, restricted_writes: true, auth_required: false });
    const plain = await fetch(relay.url.replace(/^ws/, 'http'));
    expect(await plain.text()).toMatch(/light relay/);
    const preflight = await fetch(relay.url.replace(/^ws/, 'http'), { method: 'OPTIONS' });
    expect(preflight.status).toBe(204);
  });

  it('BOARD-AC30 listens on the loopback address unless told otherwise, so it is reached through a tunnel or a front', async () => {
    const relay = await start();
    expect(relay.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
    expect(relay.port).toBeGreaterThan(0);
  });
});
