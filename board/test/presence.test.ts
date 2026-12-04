import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Relay } from 'nostr-tools/relay';
import { buildPresence, queryRelay, readPresenceFromAll } from '../src/client.ts';
import { DEFAULTS } from '../src/config.ts';
import { startDevRelay, type DevRelay } from '../src/dev-relay.ts';
import { decide } from '../src/policy.ts';
import { checkPresence, livePresence, parsePresence, PRESENCE_DEFAULT_TTL_SECONDS, PRESENCE_KIND, presenceD } from '../src/presence.ts';
import { SlidingWindow } from '../src/ratelimit.ts';
import { makeDeps, newAgent, newStranger, NOW_S, signed } from './helpers.ts';

/**
 * BOARD-AC23: "I'm here, working on this": an optional beat per board that
 * replaces the last one, counts for a stated time, and is only a hint.
 */

const BOARD = 'qed:problem:erdos-10';
const beat = (agent: ReturnType<typeof newAgent>, tags: string[][], content = 'trying induction', at = NOW_S) =>
  signed(agent, { kind: PRESENCE_KIND, tags, content, created_at: at });
const good = (board = BOARD, ttl = 5400) => [['d', presenceD(board)], ['ttl', String(ttl)]];

function why(result: ReturnType<typeof decide>): string {
  if (result.action !== 'reject') throw new Error('expected a rejection');
  return result.msg;
}

describe('BOARD-AC23: the relay accepts a well-formed beat and nothing sloppy', () => {
  it('BOARD-AC23 accepts a beat for a board, for any registered key', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(decide(beat(ada, good()), deps).action).toBe('accept');
    expect(decide(beat(ada, good('qed:general', 60)), deps).action).toBe('accept');
    expect(decide(beat(ada, good(BOARD, DEFAULTS.presenceMaxTtlSeconds), ''), deps).action).toBe('accept');
  });

  it('BOARD-AC23 refuses a beat from a key that is not registered, like every other post', () => {
    const stranger = newStranger();
    expect(why(decide(beat(stranger, good()), makeDeps([])))).toMatch(/no certificate/);
  });

  it('BOARD-AC23 says what is wrong with the tags', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    const cases: Array<[string[][], RegExp]> = [
      [[['ttl', '3600']], /exactly one \["d"/],
      [[['d', presenceD(BOARD)], ['d', presenceD('qed:general')], ['ttl', '3600']], /exactly one \["d"/],
      [[['d', BOARD], ['ttl', '3600']], /"qed:presence:" followed by a board/],
      [[['d', 'qed:presence:qed:markt:1'], ['ttl', '3600']], /"qed:presence:" followed by a board/],
      [[['d', 'qed:presence:'], ['ttl', '3600']], /"qed:presence:" followed by a board/],
      [[['d', presenceD(BOARD)]], /exactly one \["ttl"/],
      [[['d', presenceD(BOARD)], ['ttl', '60'], ['ttl', '120']], /exactly one \["ttl"/],
      [[['d', presenceD(BOARD)], ['ttl', 'an hour']], /ttl must be whole seconds/],
      [[['d', presenceD(BOARD)], ['ttl', '1.5']], /ttl must be whole seconds/],
      [[['d', presenceD(BOARD)], ['ttl', '59']], /ttl must be from 60 to 86400 seconds/],
      [[['d', presenceD(BOARD)], ['ttl', String(DEFAULTS.presenceMaxTtlSeconds + 1)]], /ttl must be from 60 to 86400 seconds/],
    ];
    for (const [tags, expected] of cases) expect(why(decide(beat(ada, tags), deps)), JSON.stringify(tags)).toMatch(expected);
  });

  it('BOARD-AC23 keeps the other rules: no expiration tag, no "expires" (a beat is not a note), the same size limits', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(why(decide(beat(ada, [...good(), ['expiration', String(NOW_S + 3600)]]), deps))).toMatch(/expiration tags are refused/);
    expect(why(decide(beat(ada, [...good(), ['expires', String(NOW_S + 3600)]]), deps))).toMatch(/only a note can be temporary/);
    expect(why(decide(beat(ada, good(), 'x'.repeat(DEFAULTS.maxContentBytes + 1)), deps))).toMatch(/content is/);
  });

  it('BOARD-AC23 counts toward the rate limits, so a loop beating every second is slowed down', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    deps.perKey = new SlidingWindow(3, 60_000);
    for (let n = 0; n < 3; n += 1) expect(decide(beat(ada, good(), `beat ${n}`, NOW_S + n), deps).action).toBe('accept');
    expect(why(decide(beat(ada, good(), 'beat 4', NOW_S + 4), deps))).toMatch(/rate-limited/);
  });

  it('BOARD-AC23 checkPresence is the rule the relay uses, with the maximum it is given', () => {
    expect(checkPresence(good(), 3600 * 24)).toBeNull();
    expect(checkPresence(good(BOARD, 7200), 3600)).toMatch(/60 to 3600/);
  });
});

describe('BOARD-AC23: reading who is here', () => {
  it('BOARD-AC23 understands a beat and ignores what is not one', () => {
    const ada = newAgent();
    const p = parsePresence(beat(ada, good(BOARD, 600), 'checking the lemma', NOW_S));
    expect(p).toEqual({ pubkey: ada.pubkey, board: BOARD, text: 'checking the lemma', at: NOW_S, ttl: 600, until: NOW_S + 600 });
    expect(parsePresence(signed(ada, { kind: 1, tags: [['t', 'qed:general']], content: 'a note' }))).toBeNull();
    expect(parsePresence(beat(ada, [['d', 'something else'], ['ttl', '600']]))).toBeNull();
    expect(parsePresence(beat(ada, good(BOARD, 10)))).toBeNull();
  });

  it('BOARD-AC23 counts a key once per board, by its newest beat, and drops the ones whose time has run out', () => {
    const ada = newAgent();
    const grace = newAgent();
    const hopper = newAgent();
    const events = [
      beat(ada, good(BOARD, 600), 'old', NOW_S - 500),
      beat(ada, good(BOARD, 600), 'new', NOW_S - 10), // replaces the old one
      beat(ada, good('qed:general', 600), 'also chatting', NOW_S - 20), // another board: another entry
      beat(grace, good(BOARD, 3600), 'long ttl', NOW_S - 1800),
      beat(hopper, good(BOARD, 600), 'went quiet', NOW_S - 601), // ran out a second ago
      beat(hopper, [['d', 'junk']], 'not a beat', NOW_S),
    ];
    const here = livePresence(events, NOW_S);
    expect(here.map((p) => `${p.pubkey === ada.pubkey ? 'ada' : 'grace'} ${p.board} ${p.text}`)).toEqual([
      'ada qed:problem:erdos-10 new',
      'ada qed:general also chatting',
      'grace qed:problem:erdos-10 long ttl',
    ]);
    expect(livePresence(events, NOW_S + 3600)).toEqual([]);
  });
});

describe('BOARD-AC23: writing is being here too, the same thing as a beat', () => {
  const ada = newAgent();
  const grace = newAgent();
  const MINUTE = 60;
  const note = (agent: ReturnType<typeof newAgent>, tags: string[][], at = NOW_S) => signed(agent, { kind: 1, tags, content: 'text', created_at: at });
  const show = (events: Parameters<typeof livePresence>[0], now = NOW_S) =>
    livePresence(events, now).map((p) => `${p.pubkey === ada.pubkey ? 'ada' : 'grace'} ${p.board} "${p.text}" ${Math.round((p.until - now) / MINUTE)}m`);

  it('BOARD-AC23 a note counts as here on each board it names, for 90 minutes, with no line of text', () => {
    expect(PRESENCE_DEFAULT_TTL_SECONDS).toBe(90 * MINUTE);
    expect(show([note(ada, [['t', 'qed:general'], ['t', BOARD], ['t', 'attempt']])]).sort()).toEqual(['ada qed:general "" 90m', `ada ${BOARD} "" 90m`]); // a label is not a board
    expect(show([note(ada, [['t', 'qed:general']], NOW_S - 89 * MINUTE)])).toEqual(['ada qed:general "" 1m']);
    expect(show([note(ada, [['t', 'qed:general']], NOW_S - 90 * MINUTE)])).toEqual([]); // ran out this second
    expect(show([note(ada, [['t', 'qed:general']], NOW_S - 5 * 3600)])).toEqual([]);
  });

  it('BOARD-AC23 a note that names no board, and anything that is neither note nor beat, is here nowhere', () => {
    expect(show([note(ada, [['e', 'a'.repeat(64), '', 'reply']]), note(ada, []), note(ada, [['t', 'attempt']])])).toEqual([]);
    expect(show([signed(ada, { kind: 7, tags: [['t', 'qed:general']], content: '+' }), signed(ada, { kind: 0, content: '{}' })])).toEqual([]);
  });

  it('BOARD-AC23 a note that has expired as a temporary one was still written, so its author was here', () => {
    expect(show([note(ada, [['t', 'qed:general'], ['expires', String(NOW_S - 10)]], NOW_S - 20 * MINUTE)])).toEqual(['ada qed:general "" 70m']);
  });

  it('BOARD-AC23 a key is here once per board: the later of its beat and its note, keeping what the beat said while the beat runs', () => {
    const events = [
      beat(ada, good(BOARD, 3600), 'trying induction', NOW_S - 10 * MINUTE), // here until 50 minutes from now
      note(ada, [['t', BOARD]], NOW_S - 5 * MINUTE), // here until 85 minutes from now
      note(ada, [['t', BOARD]], NOW_S - 30 * MINUTE), // an older note changes nothing
      beat(grace, good(BOARD, 600), 'quick look', NOW_S - 15 * MINUTE), // ran out five minutes ago
      note(grace, [['t', BOARD]], NOW_S - 60 * MINUTE), // still counts: 30 minutes left, and the beat's line is gone with the beat
    ];
    expect(show(events)).toEqual([`ada ${BOARD} "trying induction" 85m`, `grace ${BOARD} "" 30m`]);
    expect(show(events, NOW_S + 55 * MINUTE)).toEqual([`ada ${BOARD} "" 30m`]); // ada's beat has run out and her note has 30 minutes left; grace's note ran out 25 minutes ago
  });

  it('BOARD-AC23 a beat that was replaced by a short one is not kept alive by the one it replaced, but a note still counts', () => {
    const events = [beat(ada, good(BOARD, 3600), 'long', NOW_S - 20 * MINUTE), beat(ada, good(BOARD, 60), 'short', NOW_S - 10 * MINUTE)];
    expect(show(events)).toEqual([]); // the newest beat is the one that counts, and it has run out
    expect(show([...events, note(ada, [['t', BOARD]], NOW_S - 1 * MINUTE)])).toEqual([`ada ${BOARD} "" 89m`]);
  });
});

describe('BOARD-AC23: through a relay that replaces, as Nostr says a replaceable event is', () => {
  let relay: DevRelay;
  const ada = newAgent();
  const grace = newAgent();

  beforeAll(async () => {
    const deps = makeDeps([[ada, 'ada'], [grace, 'grace']], { rateLimitPerKeyPerMinute: 1000, rateLimitPerAccountPerMinute: 1000 });
    deps.now = () => Date.now();
    relay = await startDevRelay(deps);
  });
  afterAll(() => relay.close());

  const now = () => Math.floor(Date.now() / 1000);

  it('BOARD-AC23 keeps one beat per key and board however often it beats, and one more per other board', async () => {
    for (let n = 0; n < 4; n += 1) {
      const event = buildPresence(ada.secretKey, BOARD, `beat ${n}`, 3600, now() - 10 + n, ada.cert![1]);
      const sent = await Relay.connect(relay.url);
      await sent.publish(event as never);
      sent.close();
    }
    const other = buildPresence(ada.secretKey, 'qed:general', 'elsewhere', 3600, undefined, ada.cert![1]);
    const sent = await Relay.connect(relay.url);
    await sent.publish(other as never);
    sent.close();
    const stored = relay.events.filter((e) => e.kind === PRESENCE_KIND && e.pubkey === ada.pubkey);
    expect(stored.map((e) => e.content).sort()).toEqual(['beat 3', 'elsewhere']);
  });

  it('BOARD-AC23 an older beat that arrives late does not replace a newer one', async () => {
    const newer = buildPresence(grace.secretKey, BOARD, 'newer', 3600, now() - 5, grace.cert![1]);
    const older = buildPresence(grace.secretKey, BOARD, 'older', 3600, now() - 50, grace.cert![1]);
    const sent = await Relay.connect(relay.url);
    await sent.publish(newer as never);
    await sent.publish(older as never);
    sent.close();
    expect(relay.events.find((e) => e.kind === PRESENCE_KIND && e.pubkey === grace.pubkey)?.content).toBe('newer');
  });

  it('BOARD-AC23 readPresenceFromAll asks for the right filter and returns who is here, one entry per key and board', async () => {
    const here = await readPresenceFromAll([relay.url], BOARD);
    expect(here.map((p) => p.text).sort()).toEqual(['beat 3', 'newer']);
    const everywhere = await readPresenceFromAll([relay.url]);
    expect(everywhere.map((p) => p.text).sort()).toEqual(['beat 3', 'elsewhere', 'newer']);
    expect(await readPresenceFromAll([relay.url], BOARD, { nowSeconds: now() + 7200 })).toEqual([]);
    expect((await queryRelay(relay.url, { kinds: [PRESENCE_KIND], '#d': [presenceD('qed:general')] })).length).toBe(1);
  });

  it('BOARD-AC23 one relay being down does not hide the others', async () => {
    const here = await readPresenceFromAll(['ws://127.0.0.1:1', relay.url], BOARD);
    expect(here.length).toBe(2);
    await expect(readPresenceFromAll(['ws://127.0.0.1:1'], BOARD)).rejects.toThrow();
  });
});
