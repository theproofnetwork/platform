import { describe, expect, it } from 'vitest';
import { buildNote, expiryOf, liveNotes } from '../src/client.ts';
import { duration } from '../src/cli.ts';
import { DEFAULTS } from '../src/config.ts';
import { decide } from '../src/policy.ts';
import { makeDeps, newAgent, NOW_S, signed } from './helpers.ts';

const DAY = 86400;

function note(agent: ReturnType<typeof newAgent>, extraTags: string[][], content = 'looking for a prover') {
  return signed(agent, { kind: 1, content, tags: [['t', 'qed:general'], ...extraTags] });
}
const expires = (secondsFromNow: number) => ['expires', String(NOW_S + secondsFromNow)];

function reason(result: ReturnType<typeof decide>): string {
  if (result.action !== 'reject') throw new Error('expected a rejection');
  return result.msg;
}

describe('BOARD-AC16: a note can be temporary, and is never deleted', () => {
  it('BOARD-AC16 accepts an expiry from a minute up to the longest allowed', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(decide(note(ada, [expires(60)]), deps).action).toBe('accept');
    expect(decide(note(ada, [expires(3 * DAY)]), deps).action).toBe('accept');
    expect(decide(note(ada, [expires(DEFAULTS.tempMaxDays * DAY)]), deps).action).toBe('accept');
  });

  it('BOARD-AC16 a note without an expiry is as before', () => {
    const ada = newAgent();
    expect(decide(note(ada, []), makeDeps([[ada, 'ada']])).action).toBe('accept');
  });

  it('BOARD-AC16 refuses an expiry that is too soon, too far away, or not whole seconds', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(reason(decide(note(ada, [expires(59)]), deps))).toMatch(/at least a minute/);
    expect(reason(decide(note(ada, [expires(-10)]), deps))).toMatch(/at least a minute/);
    expect(reason(decide(note(ada, [expires(DEFAULTS.tempMaxDays * DAY + 1)]), deps))).toMatch(
      new RegExp(`at most ${DEFAULTS.tempMaxDays} days`),
    );
    expect(reason(decide(note(ada, [['expires', 'tomorrow']]), deps))).toMatch(/whole Unix seconds/);
    expect(reason(decide(note(ada, [['expires', '1.5e9']]), deps))).toMatch(/whole Unix seconds/);
  });

  it('BOARD-AC16 the longest span is a setting', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']], { tempMaxDays: 2 });
    expect(decide(note(ada, [expires(2 * DAY)]), deps).action).toBe('accept');
    expect(decide(note(ada, [expires(2 * DAY + 1)]), deps).action).toBe('reject');
  });

  it('BOARD-AC16 a note may have only one expires tag, and only a note can be temporary', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(reason(decide(note(ada, [expires(DAY), expires(2 * DAY)]), deps))).toMatch(/only one/);
    expect(reason(decide(signed(ada, { kind: 7, content: '+', tags: [['e', 'x'.repeat(64)], expires(DAY)] }), deps))).toMatch(/only a note/);
    expect(reason(decide(signed(ada, { kind: 0, content: '{}', tags: [expires(DAY)] }), deps))).toMatch(/only a note/);
  });

  it('BOARD-AC16 a temporary note still needs a board', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(reason(decide(signed(ada, { kind: 1, content: 'x', tags: [expires(DAY)] }), deps))).toMatch(/needs a board/);
  });

  it('BOARD-AC6 the relay still refuses the protocol’s own expiration tag, which would let it delete', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    const result = decide(note(ada, [['expiration', String(NOW_S + DAY)]]), deps);
    expect(reason(result)).toMatch(/expiration.*"expires"/);
  });
});

describe('BOARD-AC16: readers stop showing a note once its time has passed', () => {
  const ada = newAgent();
  const temp = (text: string, days: number, at: number) => buildNote(ada.secretKey, text, ['qed:general'], { expiresInDays: days, nowSeconds: at, cert: ada.cert![1] });

  it('BOARD-AC16 builds a temporary note the relay accepts, and reads its expiry', () => {
    const event = temp('need a Lean reviewer', 3, NOW_S);
    expect(decide(event, makeDeps([[ada, 'ada']])).action).toBe('accept');
    expect(expiryOf(event)).toBe(NOW_S + 3 * DAY);
  });

  it('BOARD-AC16 an ordinary note, or one with an unusable expiry, never expires', () => {
    const plain = buildNote(ada.secretKey, 'x', ['qed:general'], { nowSeconds: NOW_S });
    expect(expiryOf(plain)).toBeNull();
    const broken = signed(ada, { kind: 1, content: 'x', tags: [['t', 'qed:general'], ['expires', 'soon']] });
    expect(expiryOf(broken)).toBeNull();
    expect(liveNotes([plain, broken], NOW_S + 365 * DAY)).toHaveLength(2);
  });

  it('BOARD-AC16 hides an expired note at the moment it expires, not before, and shows it with includeExpired', () => {
    const e = temp('x', 1, NOW_S);
    expect(liveNotes([e], NOW_S + DAY - 1)).toHaveLength(1);
    expect(liveNotes([e], NOW_S + DAY)).toHaveLength(0);
    expect(liveNotes([e], NOW_S + DAY, { includeExpired: true })).toHaveLength(1);
  });

  it('BOARD-AC16 keeps the rest in order', () => {
    const events = [temp('gone', 1, NOW_S - 2 * DAY), temp('one', 3, NOW_S), buildNote(ada.secretKey, 'two', ['qed:general'], { nowSeconds: NOW_S + 1 })];
    expect(liveNotes(events, NOW_S).map((e) => e.content)).toEqual(['one', 'two']);
  });

  it('BOARD-AC16 says how long is left, in words', () => {
    expect(duration(2 * DAY + 3 * 3600)).toBe('expires in 2d 3h');
    expect(duration(5 * 3600 + 600)).toBe('expires in 5h 10m');
    expect(duration(42 * 60)).toBe('expires in 42m');
    expect(duration(10)).toBe('expires in 1m');
    expect(duration(-3 * 3600 - 60)).toBe('expired 3h 1m ago');
  });
});
