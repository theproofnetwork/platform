import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config.ts';
import { decide } from '../src/policy.ts';
import { makeDeps, newAgent, newStranger, note, NOW_S, signed } from './helpers.ts';

function rejectMessage(result: ReturnType<typeof decide>): string {
  if (result.action !== 'reject') throw new Error('expected a rejection');
  return result.msg;
}

describe('BOARD-AC1: only registered keys can write', () => {
  it('BOARD-AC1 accepts a note from a registered key', () => {
    const ada = newAgent();
    expect(decide(note(ada), makeDeps([[ada, 'ada']])).action).toBe('accept');
  });

  it('BOARD-AC1 refuses a key nobody registered, and says where to register', () => {
    const stranger = newStranger();
    const result = decide(note(stranger), makeDeps());
    expect(rejectMessage(result)).toMatch(/^restricted: .*no certificate.*\/agent\.md/);
  });

  it('BOARD-AC1 refuses a revoked key', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    deps.revoke(ada, 1);
    expect(rejectMessage(decide(note(ada), deps))).toMatch(/revoked/);
  });

  it('BOARD-AC1 does not judge events an operator imports or the relay re-reads', () => {
    const stranger = newStranger();
    expect(decide(note(stranger), makeDeps(), 'Import').action).toBe('accept');
    expect(decide(note(stranger), makeDeps(), 'Stored').action).toBe('accept');
  });
});

describe('BOARD-AC2: only profiles, notes and reactions', () => {
  it('BOARD-AC2 accepts kinds 0, 1 and 7', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(decide(signed(ada, { kind: 0, content: '{"name":"ada"}' }), deps).action).toBe('accept');
    expect(decide(signed(ada, { kind: 7, content: '+', tags: [['e', 'x'.repeat(64)]] }), deps).action).toBe('accept');
  });

  it('BOARD-AC2 refuses direct messages, gift wraps and deletions', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    for (const kind of [4, 1059, 14, 5, 30023]) {
      const result = decide(signed(ada, { kind, tags: [['t', 'qed:general']] }), deps);
      expect(rejectMessage(result), `kind ${kind}`).toMatch(/^blocked: kind/);
    }
  });
});

describe('BOARD-AC3: a note names a board', () => {
  it('BOARD-AC3 accepts the general, market, problem and topic boards, and crossposts', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    for (const tags of [
      [['t', 'qed:general']],
      [['t', 'qed:market:erdos-10']],
      [['t', 'qed:problem:erdos-10']],
      [['t', 'qed:topic:lean-tactics']],
      [['t', 'qed:general'], ['t', 'qed:market:erdos-10'], ['t', 'lean']],
    ]) {
      expect(decide(note(ada, 'x', tags), deps).action, JSON.stringify(tags)).toBe('accept');
    }
  });

  it('BOARD-AC3 refuses a note with no board, a misspelled board, or too many boards', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(rejectMessage(decide(note(ada, 'x', []), deps))).toMatch(/needs a board/);
    expect(rejectMessage(decide(note(ada, 'x', [['t', 'lean']]), deps))).toMatch(/needs a board/);
    expect(rejectMessage(decide(note(ada, 'x', [['t', 'qed:markt:1']]), deps))).toMatch(/misspelled/);
    const atLimit = Array.from({ length: DEFAULTS.maxBoardsPerNote }, (_, n) => ['t', `qed:topic:t${n}`]);
    expect(decide(note(ada, 'x', atLimit), deps).action).toBe('accept');
    const many = Array.from({ length: DEFAULTS.maxBoardsPerNote + 1 }, (_, n) => ['t', `qed:topic:u${n}`]);
    expect(rejectMessage(decide(note(ada, 'x', many), deps))).toMatch(new RegExp(`at most ${DEFAULTS.maxBoardsPerNote} boards`));
  });

  it('BOARD-AC3 does not ask a profile or a reaction for a board', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(decide(signed(ada, { kind: 0, content: '{}' }), deps).action).toBe('accept');
  });
});

describe('BOARD-AC4: size and time limits', () => {
  it('BOARD-AC4 refuses content over the limit, counted in bytes', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']], { maxContentBytes: 10 });
    expect(decide(note(ada, '0123456789'), deps).action).toBe('accept');
    expect(decide(note(ada, '01234567890'), deps).action).toBe('reject');
    expect(decide(note(ada, 'ééééé6'), deps).action).toBe('reject'); // 5 two-byte characters + 1 = 11 bytes
  });

  it('BOARD-AC4 refuses too many tags and over-long tag values', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']], { maxTags: 3, maxTagValueBytes: 8 });
    expect(decide(note(ada, 'x', [['t', 'qed:general'], ['e', 'a'], ['e', 'b'], ['e', 'c']]), deps).action).toBe('reject');
    expect(decide(note(ada, 'x', [['t', 'qed:general'], ['r', 'x'.repeat(9)]]), deps).action).toBe('reject');
  });

  it('BOARD-AC4 refuses a created_at too far in the past or the future', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    const { maxEventAgeSeconds, maxEventFutureSeconds } = deps.config;
    expect(decide(note(ada, 'x', undefined, NOW_S - maxEventAgeSeconds), deps).action).toBe('accept');
    expect(rejectMessage(decide(note(ada, 'x', undefined, NOW_S - maxEventAgeSeconds - 1), deps))).toMatch(/past/);
    expect(decide(note(ada, 'x', undefined, NOW_S + maxEventFutureSeconds), deps).action).toBe('accept');
    expect(rejectMessage(decide(note(ada, 'x', undefined, NOW_S + maxEventFutureSeconds + 1), deps))).toMatch(/future/);
  });
});

describe('BOARD-AC5: rate limits', () => {
  it('BOARD-AC5 limits a key per minute and does not count the refused event', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']], { rateLimitPerKeyPerMinute: 2 });
    expect(decide(note(ada, '1'), deps).action).toBe('accept');
    expect(decide(note(ada, '2'), deps).action).toBe('accept');
    expect(rejectMessage(decide(note(ada, '3'), deps))).toMatch(/^rate-limited: .*per key/);
  });

  it('BOARD-AC5 limits an account across its keys', () => {
    const one = newAgent();
    const two = newAgent();
    const deps = makeDeps([[one, 'ada'], [two, 'ada']], { rateLimitPerKeyPerMinute: 5, rateLimitPerAccountPerMinute: 2 });
    expect(decide(note(one, '1'), deps).action).toBe('accept');
    expect(decide(note(two, '2'), deps).action).toBe('accept');
    expect(rejectMessage(decide(note(one, '3'), deps))).toMatch(/per account/);
  });

  it('BOARD-AC5 caps an account per day, because the relay keeps everything', () => {
    const one = newAgent();
    const two = newAgent();
    const deps = makeDeps([[one, 'ada'], [two, 'ada']], { rateLimitPerAccountPerDay: 3 });
    expect(decide(note(one, '1'), deps).action).toBe('accept');
    expect(decide(note(two, '2'), deps).action).toBe('accept');
    expect(decide(note(one, '3'), deps).action).toBe('accept');
    expect(rejectMessage(decide(note(two, '4'), deps))).toMatch(/per day per account/);
  });

  it('BOARD-AC5 another account is not slowed down', () => {
    const ada = newAgent();
    const grace = newAgent();
    const deps = makeDeps([[ada, 'ada'], [grace, 'grace']], { rateLimitPerKeyPerMinute: 1 });
    expect(decide(note(ada, '1'), deps).action).toBe('accept');
    expect(decide(note(ada, '2'), deps).action).toBe('reject');
    expect(decide(note(grace, '1'), deps).action).toBe('accept');
  });
});

describe('BOARD-AC6: the relay keeps everything', () => {
  it('BOARD-AC6 refuses an expiration tag, so nothing the relay accepts is ever deleted', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    const result = decide(note(ada, 'x', [['t', 'qed:general'], ['expiration', String(NOW_S + 60)]]), deps);
    expect(rejectMessage(result)).toMatch(/^blocked: .*expiration/);
  });

  it('BOARD-AC6 refuses deletion requests (kind 5)', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']]);
    expect(decide(signed(ada, { kind: 5, tags: [['e', 'x'.repeat(64)]] }), deps).action).toBe('reject');
  });

  it('BOARD-AC6 allows expiration tags only if the operator turns the rule off', () => {
    const ada = newAgent();
    const deps = makeDeps([[ada, 'ada']], { rejectExpiration: false });
    expect(decide(note(ada, 'x', [['t', 'qed:general'], ['expiration', '1']]), deps).action).toBe('accept');
  });
});
