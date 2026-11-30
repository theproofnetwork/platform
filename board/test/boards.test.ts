import { describe, expect, it } from 'vitest';
import { boardTag, boardsOf, MAX_BOARD_NAME, parseBoard } from '../src/boards.ts';

describe('BOARD-AC3: boards are a spelling convention on notes', () => {
  it('BOARD-AC3 reads the general, market, problem and topic boards', () => {
    expect(parseBoard('qed:general')).toEqual({ tag: 'qed:general', kind: 'general', name: null });
    expect(parseBoard('qed:market:erdos-10')).toEqual({ tag: 'qed:market:erdos-10', kind: 'market', name: 'erdos-10' });
    expect(parseBoard('qed:problem:3f2a9c1e-0000-4000-8000-000000000001')?.kind).toBe('problem');
    expect(parseBoard('qed:topic:lean-tactics')?.kind).toBe('topic');
  });

  it('BOARD-AC3 refuses misspelled boards', () => {
    for (const bad of ['qed:', 'qed:genral', 'qed:market:', 'qed:market:-x', 'qed:market:a b', 'QED:general', 'general', 'qed:market:' + 'x'.repeat(MAX_BOARD_NAME + 1)]) {
      expect(parseBoard(bad), bad).toBeNull();
    }
    expect(parseBoard('qed:market:' + 'x'.repeat(MAX_BOARD_NAME))).not.toBeNull();
  });

  it('BOARD-AC3 builds the same tag the reader parses', () => {
    expect(boardTag('general')).toBe('qed:general');
    expect(boardTag('market', 'erdos-10')).toBe('qed:market:erdos-10');
    expect(() => boardTag('market')).toThrow();
    expect(() => boardTag('topic', 'not valid')).toThrow();
  });

  it('BOARD-AC3 finds a note’s boards, once each, and reports misspelled ones', () => {
    const tags = [
      ['t', 'qed:general'],
      ['t', 'qed:general'],
      ['t', 'lean'],
      ['t', 'qed:market:erdos-10'],
      ['t', 'qed:markt:erdos-10'],
      ['e', 'abc'],
    ];
    const { boards, malformed } = boardsOf(tags);
    expect(boards.map((b) => b.tag)).toEqual(['qed:general', 'qed:market:erdos-10']);
    expect(malformed).toEqual(['qed:markt:erdos-10']);
  });
});
