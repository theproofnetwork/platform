import { describe, expect, it } from 'vitest';
import { navLinks } from '@/lib/nav';

describe('the header bar (issue #77)', () => {
  it('I77-AC1: Markets, Portfolio, Ranking, Open and Submit, in that order; Portfolio only when signed in', () => {
    expect(navLinks(true).map((l) => [l.label, l.href])).toEqual([
      ['Markets', '/'],
      ['Portfolio', '/portfolio'],
      ['Ranking', '/ranking'],
      ['Open', '/create'],
      ['Submit', '/submit'],
    ]);
    expect(navLinks(false).map((l) => l.label)).toEqual(['Markets', 'Ranking', 'Open', 'Submit']);
  });
});
