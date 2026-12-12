import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config.ts';
import { decide } from '../src/policy.ts';
import { SlidingWindow } from '../src/ratelimit.ts';
import { makeDeps, newAgent, newStranger, note, NOW_MS, NOW_S, signed } from './helpers.ts';

/**
 * BOARD-AC22: the limits are guard rails, not a style guide. Generous by
 * default, one real cap (bytes per account per day), and events copied from
 * another relay are not judged by the clock or the rate limits.
 */

function rejected(result: ReturnType<typeof decide>): string {
  if (result.action !== 'reject') throw new Error('expected a rejection');
  return result.msg;
}

const DAY_MS = 86_400_000;
/** What an event weighs against the byte allowance: the whole event, with its certificate. */
const sizeOf = (event: unknown) => Buffer.byteLength(JSON.stringify(event), 'utf8');

describe('BOARD-AC22: a window that can count more than one per hit', () => {
  it('BOARD-AC22 counts events as before (weight 1) and sizes when given a weight', () => {
    const events = new SlidingWindow(2, 60_000);
    expect(events.hit('a', 0)).toBe(true);
    expect(events.hit('a', 1)).toBe(true);
    expect(events.hit('a', 2)).toBe(false);
    expect(events.hit('b', 2)).toBe(true);

    const bytes = new SlidingWindow(1000, DAY_MS);
    expect(bytes.hit('a', 0, 600)).toBe(true);
    expect(bytes.wouldRefuse('a', 1, 401)).toBe(true);
    expect(bytes.wouldRefuse('a', 1, 400)).toBe(false);
    expect(bytes.hit('a', 1, 401)).toBe(false); // refused, and nothing was counted
    expect(bytes.hit('a', 1, 400)).toBe(true);
    expect(bytes.hit('a', 2, 1)).toBe(false);
  });

  it('BOARD-AC22 gives the room back as the window slides, and forgets idle keys', () => {
    const bytes = new SlidingWindow(1000, 1000);
    bytes.hit('a', 0, 1000);
    expect(bytes.wouldRefuse('a', 999, 1)).toBe(true);
    expect(bytes.wouldRefuse('a', 1001, 1000)).toBe(false);
    bytes.prune(5000);
    expect(bytes.wouldRefuse('a', 5000, 1000)).toBe(false);
  });
});

describe('BOARD-AC22: generous defaults', () => {
  it('BOARD-AC22 takes a long note, many tags and many boards, and refuses only past the limit', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    const long = 'x'.repeat(DEFAULTS.maxContentBytes);
    expect(decide(note(ada, long), deps).action).toBe('accept');
    expect(rejected(decide(note(ada, long + 'x'), deps))).toMatch(/content is \d+ bytes, the limit is 100000/);

    const boards = Array.from({ length: DEFAULTS.maxBoardsPerNote }, (_, n) => ['t', `qed:topic:b${n}`]);
    // the certificate is a tag too
    const others = Array.from({ length: DEFAULTS.maxTags - boards.length - 1 }, (_, n) => ['x', `v${n}`]);
    expect(decide(note(ada, 'many tags', [...boards, ...others]), deps).action).toBe('accept');
    expect(rejected(decide(note(ada, 'one too many', [...boards, ...others, ['x', 'y']]), deps))).toMatch(/tags, the limit is 200/);

    const wide = [['t', 'qed:general'], ['x', 'v'.repeat(DEFAULTS.maxTagValueBytes)]];
    expect(decide(note(ada, 'wide', wide), deps).action).toBe('accept');
    expect(rejected(decide(note(ada, 'wider', [['t', 'qed:general'], ['x', 'v'.repeat(DEFAULTS.maxTagValueBytes + 1)]]), deps))).toMatch(/tag value is longer than 1024/);
  });

  it('BOARD-AC22 caps the whole event too, so content and tags that are each allowed cannot add up past what the relay holds', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    const boards = [['t', 'qed:general']];
    const fat = Array.from({ length: DEFAULTS.maxTags - 2 }, (_, n) => ['x', `${n}`.padEnd(DEFAULTS.maxTagValueBytes, 'v')]);
    // every part is within its own limit, together they are about 200 KB
    const message = rejected(decide(note(ada, 'x'.repeat(DEFAULTS.maxContentBytes), [...boards, ...fat]), deps));
    expect(message).toMatch(/the event is \d+ bytes, the limit is 131072/);
    // the same tags with a short note fit
    const lean = Math.floor((DEFAULTS.maxEventBytes - 3000) / fat.length);
    const fits = Array.from({ length: fat.length }, (_, n) => ['x', `${n}`.padEnd(lean, 'v')]);
    expect(decide(note(ada, 'short', [...boards, ...fits]), deps).action).toBe('accept');
  });

  it('BOARD-AC22 takes a note written up to a day ago (a script that was offline) but not a week ago', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(decide(note(ada, 'late', [['t', 'qed:general']], NOW_S - DEFAULTS.maxEventAgeSeconds), deps).action).toBe('accept');
    expect(rejected(decide(note(ada, 'older', [['t', 'qed:general']], NOW_S - 7 * 86_400), deps))).toMatch(/too far in the past/);
  });

  it('BOARD-AC22 a burst of a minute is fine: the per key and per account limits are the guard rail, not a throttle', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    for (let n = 0; n < DEFAULTS.rateLimitPerKeyPerMinute; n += 1) {
      expect(decide(note(ada, `n${n}`), deps).action, `note ${n}`).toBe('accept');
    }
    expect(rejected(decide(note(ada, 'one more'), deps))).toMatch(new RegExp(`at most ${DEFAULTS.rateLimitPerKeyPerMinute} events per minute per key`));
  });
});

describe('BOARD-AC22: bytes per account per day, the one cap that matters for a relay that never deletes', () => {
  const body = 'y'.repeat(900);
  // The allowance is worked out from what these events really weigh (a certificate is part of every one), so the
  // tests say "room for two of these and a small one" and not a number that changes with the certificate.
  const heavy = sizeOf(note(newAgent(), body + '1'));
  const small = sizeOf(note(newAgent(), 'small'));

  it('BOARD-AC22 refuses what would pass the daily byte allowance, says so, and does not count a refusal', () => {
    const ada = newAgent();
    const allowance = 2 * heavy + small + 50;
    const deps = makeDeps([[ada, 'ada']], { maxBytesPerAccountPerDay: allowance });
    expect(decide(note(ada, body + '1'), deps).action).toBe('accept');
    expect(decide(note(ada, body + '2'), deps).action).toBe('accept');
    const refusal = rejected(decide(note(ada, body + '3'), deps));
    expect(refusal).toMatch(new RegExp(`rate-limited: at most ${allowance.toLocaleString('en-US')} bytes per day per account`));
    // the refusal counted nothing, so a small note still fits
    expect(decide(note(ada, 'small'), deps).action).toBe('accept');
  });

  it('BOARD-AC22 is per account, across its keys, and not per relay visitor', () => {
    const first = newAgent();
    const second = newAgent();
    const other = newAgent();
    const deps = makeDeps([[first, 'ada'], [second, 'ada'], [other, 'grace']], { maxBytesPerAccountPerDay: 2 * heavy + 50 });
    expect(decide(note(first, body + 'a'), deps).action).toBe('accept');
    expect(decide(note(second, body + 'b'), deps).action).toBe('accept');
    expect(rejected(decide(note(first, body + 'c'), deps))).toMatch(/bytes per day per account/);
    expect(decide(note(other, body + 'd'), deps).action).toBe('accept');
  });

  it('BOARD-AC22 gives the room back after a day', () => {
    const ada = newAgent();
    let now = NOW_MS;
    const deps = makeDeps([[ada, 'ada']], { maxBytesPerAccountPerDay: heavy + 50 });
    deps.now = () => now;
    expect(decide(note(ada, body + '1'), deps).action).toBe('accept');
    expect(decide(note(ada, body + '2'), deps).action).toBe('reject');
    now += DAY_MS + 1000;
    const later = signed(ada, { kind: 1, content: body + '3', tags: [['t', 'qed:general']], created_at: Math.floor(now / 1000) });
    expect(decide(later, deps).action).toBe('accept');
  });

  it('BOARD-AC22 can be switched off with 0', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']], { maxBytesPerAccountPerDay: 0 });
    for (let n = 0; n < 5; n += 1) expect(decide(note(ada, body + n), deps).action).toBe('accept');
  });
});

describe('BOARD-AC22: events copied in from another relay (strfry stream / sync)', () => {
  const old = NOW_S - 3 * 86_400;

  it('BOARD-AC22 are not judged by the age window, which live posts are', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    const event = note(ada, 'written three days ago', [['t', 'qed:general']], old);
    expect(rejected(decide(event, deps, 'IP4'))).toMatch(/too far in the past/);
    expect(decide(event, deps, 'Stream').action).toBe('accept');
    expect(decide(event, deps, 'Sync').action).toBe('accept');
  });

  it('BOARD-AC22 still have to be from a registered key, a kind we accept, and spelled right', () => {
    const ada = newAgent();
    const stranger = newStranger();
    const deps = makeDeps([[ada, 'ada']]);
    expect(rejected(decide(note(stranger, 'hi', [['t', 'qed:general']], old), deps, 'Stream'))).toMatch(/no certificate/);
    expect(rejected(decide(signed(ada, { kind: 4, content: 'dm', created_at: old }), deps, 'Stream'))).toMatch(/kind 4 is not accepted/);
    expect(rejected(decide(note(ada, 'x', [['t', 'qed:markt:1']], old), deps, 'Sync'))).toMatch(/misspelled/);
    expect(rejected(decide(note(ada, 'x'.repeat(DEFAULTS.maxContentBytes + 1), [['t', 'qed:general']], old), deps, 'Stream'))).toMatch(/content is/);
    expect(rejected(decide(note(ada, 'from the future', [['t', 'qed:general']], NOW_S + 3600), deps, 'Stream'))).toMatch(/too far in the future/);
  });

  it('BOARD-AC22 are not counted against the rate limits, and do not use up a live writer’s allowance', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']], { rateLimitPerKeyPerMinute: 1, maxBytesPerAccountPerDay: 100_000 });
    deps.perKey = new SlidingWindow(1, 60_000);
    for (let n = 0; n < 5; n += 1) {
      expect(decide(note(ada, `copy ${n}`, [['t', 'qed:general']], old + n), deps, 'Stream').action).toBe('accept');
    }
    expect(decide(note(ada, 'live'), deps, 'IP4').action).toBe('accept');
    expect(decide(note(ada, 'live again'), deps, 'IP4').action).toBe('reject');
  });

  it('BOARD-AC22 keep a temporary note’s label valid as of when it was written, so an old temporary note can be copied', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    // written 3 days ago, lasting 2 days: over for a day by now. A live post may not say that, a copy may.
    const event = note(ada, 'was temporary', [['t', 'qed:general'], ['expires', String(old + 2 * 86_400)]], old);
    expect(rejected(decide(event, deps, 'IP4'))).toMatch(/too far in the past/);
    expect(decide(event, deps, 'Stream').action).toBe('accept');
    // but not a label that was never valid: too far from when it was written
    const never = note(ada, 'bad label', [['t', 'qed:general'], ['expires', String(old + (DEFAULTS.tempMaxDays + 1) * 86_400)]], old);
    expect(rejected(decide(never, deps, 'Stream'))).toMatch(/at most 30 days/);
  });

  it('BOARD-AC22 stored events and imports an operator makes are not judged at all, as before', () => {
    const stranger = newStranger();
    const deps = makeDeps([]);
    expect(decide(note(stranger, 'backup', [['t', 'qed:general']], old), deps, 'Import').action).toBe('accept');
    expect(decide(note(stranger, 'backup', [['t', 'qed:general']], old), deps, 'Stored').action).toBe('accept');
  });
});
