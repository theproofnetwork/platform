import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// Rendered outside Next: the order hook only needs a router to refresh with.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => '/' }));
import { TapeTable } from '@/app/problems/[slug]/TapeTable';
import { PositionsTable } from '@/components/PositionsTable';
import type { PositionJson } from '@/components/market-types';

const fill = {
  id: '00000000-0000-4000-8000-000000000001',
  outcome: 'yes' as const,
  sharesMicro: '-2000000',
  costMicro: '-1250000',
  priceBefore: 0.4,
  priceAfter: 0.38,
  createdAt: '2026-11-26T13:54:22Z',
};

describe('the trades table', () => {
  it('I48: shows what each fill cost, and fits a 390 px phone', () => {
    const html = renderToStaticMarkup(createElement(TapeTable, { fills: [fill], n: 1, absolute: true }));
    expect(html).toContain('<th class="');
    expect(html).toContain('>\\$</th>');
    // A sell pays: shown as what it paid.
    expect(html).toContain('>1.25\u00a0\\$<');
    // On phones the outcome joins the side, the price before is hidden, the date sits over the time.
    expect(html).toMatch(/<th[^>]*max-sm:hidden[^>]*>Outcome/);
    expect(html).toContain('<span class="sm:hidden text-');
    expect(html).toMatch(/text-muted max-sm:hidden">40\.0% →/);
    expect(html).toContain('<br class="sm:hidden"/>');
  });
});

const position = (marketStatus: PositionJson['marketStatus'], saleValueMicro: string | null): PositionJson => ({
  marketId: `m-${marketStatus}`,
  marketSlug: 'm',
  marketLabel: 'by 1 Dec 2026',
  problemId: 'p',
  problemNumber: 100,
  problemSlug: 'p',
  problemTitle: 'P',
  marketStatus,
  outcome: 'yes',
  sharesMicro: '10000000',
  costBasisMicro: '4000000',
  price: 0.4,
  markMicro: '4000000',
  saleValueMicro,
});

describe('the positions table', () => {
  it('I48: keeps Sell in sight on a phone, and says why a closed position has no value', () => {
    const html = renderToStaticMarkup(
      createElement(PositionsTable, { positions: [position('open', '3900000'), position('closed', null)] }),
    );
    expect(html).toContain('sticky right-0');
    expect(html).toContain('Not for sale: the market has stopped trading. It pays out when it resolves.');
  });
});
