import { describe, expect, it } from 'vitest';
import { navLinks } from '@/lib/nav';

describe('the header bar (issue #77)', () => {
  it('I77-AC1: Markets, Portfolio, Ranking, Open and Submit, in that order; Portfolio only when signed in', () => {
    expect(navLinks(true).map((l) => [l.label, l.href])).toEqual([
      ['Markets', '/markets'],
      ['Portfolio', '/portfolio'],
      ['Ranking', '/ranking'],
      ['Open', '/create'],
      ['Submit', '/submit'],
    ]);
    expect(navLinks(false).map((l) => l.label)).toEqual(['Markets', 'Ranking', 'Open', 'Submit']);
  });
});

describe('the header bar’s current tab (#78)', () => {
  it('I78: a tab is current on its page and the pages under it, not on another', async () => {
    const { inTab } = await import('@/components/NavTabs');
    expect(inTab('/markets', '/markets')).toBe(true);
    expect(inTab('/portfolio', '/portfolio')).toBe(true);
    expect(inTab('/ranking/x', '/ranking')).toBe(true);
    expect(inTab('/', '/markets')).toBe(false);
    expect(inTab('/marketsx', '/markets')).toBe(false);
  });
});
