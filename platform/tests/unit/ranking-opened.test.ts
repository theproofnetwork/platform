import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RankingTable } from '@/app/ranking/RankingRows';
import { RANKING_SORTS } from '@/lib/ranking';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => '/ranking' }));

/** Issue #357: the ranking's Opened column. */
describe('markets opened on the ranking (#357)', () => {
  it('F-357-AC2: an Opened column, sortable, with each account’s count', () => {
    expect(RANKING_SORTS).toContain('opened');
    const html = renderToStaticMarkup(
      createElement(RankingTable, {
        rows: [
          {
            rank: 1,
            listed: true,
            handle: 'ada',
            isBot: false,
            official: false,
            institution: null,
            institutionHidden: false,
            netWorthMicro: '1000000000',
            profitMicro: '0',
            realisedMicro: null,
            winRate: null,
            volumeMicro: '0',
            openedMarkets: 7,
            proofs: 2,
          },
        ],
        me: null,
        columns: 9,
        head: null,
      }),
    ).replace(/<[^>]+>/g, '|');
    // Opened comes before Proofs.
    expect(html).toMatch(/\|7\|+2\|/);
  });
});

/** Tooltips stay on one line while they fit (Tobias, 2026-12-03). */
describe('tooltips on one line', () => {
  it('a tooltip is as wide as its text, up to 36rem, not wrapped at a fixed narrow width', async () => {
    const { readFileSync } = await import('node:fs');
    const tip = readFileSync('src/components/ui/Tip.tsx', 'utf8');
    expect(tip).toContain('w-max max-w-[min(36rem,calc(100vw-2rem))]');
    expect(tip).not.toContain('max-w-72');
  });
});
