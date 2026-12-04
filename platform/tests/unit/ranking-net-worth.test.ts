import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RankingTable } from '@/app/ranking/RankingRows';
import { RANKING_COLUMNS } from '@/app/ranking/rank-columns';
import { RANKING_SORTS } from '@/lib/ranking';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => '/ranking' }));

/** Issue #268: the ranking page's Net worth column, first and the default order. */
describe('the ranking page by net worth (#268)', () => {
  it('F-268-AC3: Net worth is the first column and the default order, kept out of the address', () => {
    expect(RANKING_SORTS[0]).toBe('netWorth');
    const page = readFileSync('src/app/ranking/page.tsx', 'utf8');
    expect(page).toContain("isRankingSort(sortParam) ? sortParam : 'netWorth'");
    // Left out of the address when it is the one the page starts with (`hrefWith` skips a default).
    expect(page).toContain("const DEFAULTS = { sort: 'netWorth', order: 'desc' };");
    // The columns are shared with the institutions' pages (#362): Net worth first.
    expect(RANKING_COLUMNS[0]).toMatchObject({ sort: 'netWorth', phrase: 'net worth', label: 'Net worth' });

    const html = renderToStaticMarkup(
      createElement(RankingTable, {
        me: null,
        columns: 8,
        head: null,
        rows: [
          {
            rank: 1,
            listed: true,
            handle: 'bob',
            isBot: false,
            official: false,
            institution: null,
            institutionHidden: false,
            netWorthMicro: '1230000000',
            profitMicro: '230000000',
            realisedMicro: '230000000',
            winRate: 1,
            volumeMicro: '7000000',
            openedMarkets: 0,
            proofs: 0,
          },
        ],
      }),
    ).replace(/<[^>]+>/g, ' ');
    // Net worth before what was earned.
    // Short, as its two significant figures (#355): 1.2k, not 1,230.
    expect(html.indexOf('1.2k')).toBeGreaterThan(-1);
    expect(html.indexOf('1.2k')).toBeLessThan(html.indexOf('+230'));
  });
});
