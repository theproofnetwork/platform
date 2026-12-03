import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RankingTable, type RankRow } from '@/app/ranking/RankingRows';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push() {} }), usePathname: () => '/ranking' }));

/** Issue #336: the ranking table after a search for a trader. */

const row = (rank: number): RankRow => ({
  rank,
  listed: true,
  handle: `trader-${String(rank).padStart(2, '0')}`,
  isBot: false,
  official: false,
  institution: null,
  institutionHidden: false,
  netWorthMicro: '1000000000',
  profitMicro: '0',
  realisedMicro: null,
  winRate: null,
  volumeMicro: '0',
  openedMarkets: 0,
  proofs: 0,
});

const table = (all: boolean) =>
  renderToStaticMarkup(
    createElement(RankingTable, {
      me: null,
      all,
      columns: 8,
      head: null,
      rows: Array.from({ length: 25 }, (_, i) => row(i + 1)),
    }),
  );

describe('the ranking table after a search (#336)', () => {
  it('F-336-AC8: folds the rows after the top ten, as before', () => {
    const html = table(false);
    expect(html).toContain('trader-10');
    expect(html).not.toContain('trader-11');
    expect(html).toContain('show 15 more (#11–25)');
  });

  it('F-336-AC8: shows every row, with no fold, when the page searched for a trader', () => {
    const html = table(true);
    expect(html).toContain('trader-25');
    expect(html).not.toContain('more (#');
  });

  it('F-336-AC8: has no search box of its own: the filter bar searches', () => {
    expect(table(false)).not.toContain('Find a trader');
    expect(table(false)).not.toContain('role="search"');
  });
});
