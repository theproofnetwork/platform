import { describe, expect, it } from 'vitest';
import { shownRows } from '@/app/ranking/RankingRows';

describe('the ranking’s folded rows (#78)', () => {
  const ids = (parts: ReturnType<typeof shownRows>) => parts.map((p) => ('i' in p ? p.i : `${p.from}-${p.to}`));

  it('I78: the top ten, five either side of you, and the rest folded', () => {
    expect(ids(shownRows(40, 25, new Set()))).toEqual([
      ...Array.from({ length: 10 }, (_, i) => i),
      '10-20',
      ...Array.from({ length: 11 }, (_, i) => 20 + i),
      '31-40',
    ]);
  });

  it('I78: a gap opened shows its rows; without you, only the top ten', () => {
    expect(ids(shownRows(14, -1, new Set([10])))).toEqual(Array.from({ length: 14 }, (_, i) => i));
    expect(ids(shownRows(14, -1, new Set()))).toEqual([...Array.from({ length: 10 }, (_, i) => i), '10-14']);
  });
});
