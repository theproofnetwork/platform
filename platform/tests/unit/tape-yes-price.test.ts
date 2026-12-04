import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { FillJson } from '@/components/market-types';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {} }),
  usePathname: () => '/',
  notFound: () => {
    throw new Error('not found');
  },
}));

// The trade page reads one trade; here it is whichever one the test sets.
let trade: Record<string, unknown> | null = null;
vi.mock('@/server/views', () => ({ findTrade: async () => trade }));

const { TapeTable } = await import('@/app/problems/[slug]/TapeTable');
const { default: TradePage } = await import('@/app/trades/[id]/page');
const { yesOf } = await import('@/components/market-types');

// The order's prices are those of the outcome traded (`engine.ts`: `prices(...)[index]`). In these four fills
// YES is 50% before and 36.5% after the NO buy, then moves back up, so the NO prices are the mirror image.
const fill = (id: string, o: Partial<FillJson>): FillJson => ({
  id,
  outcome: 'yes',
  sharesMicro: '1000000',
  costMicro: '500000',
  priceBefore: 0.5,
  priceAfter: 0.6,
  createdAt: '2026-11-26T13:54:22Z',
  ...o,
});

const yesBuy = fill('00000000-0000-4000-8000-000000000001', { priceBefore: 0.5, priceAfter: 0.6 });
// A NO buy of the NO price 0.5 -> 0.635: YES 0.5 -> 0.365.
const noBuy = fill('00000000-0000-4000-8000-000000000002', { outcome: 'no', priceBefore: 0.5, priceAfter: 0.635 });
// A YES sell takes YES down: 0.6 -> 0.55.
const yesSell = fill('00000000-0000-4000-8000-000000000003', {
  sharesMicro: '-1000000',
  costMicro: '-500000',
  priceBefore: 0.6,
  priceAfter: 0.55,
});
// A NO sell takes the NO price down, so YES up: NO 0.635 -> 0.6 is YES 0.365 -> 0.4.
const noSell = fill('00000000-0000-4000-8000-000000000004', {
  outcome: 'no',
  sharesMicro: '-1000000',
  costMicro: '-500000',
  priceBefore: 0.635,
  priceAfter: 0.6,
});

/** The price cell of each row, as text: "50.0% → 60.0%". */
function priceCells(html: string): string[] {
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].slice(1);
  return rows.map((r) => {
    const cells = [...r[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)];
    return cells[cells.length - 1][1]
      .replace(/<!-- -->/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  });
}

describe('the tape shows the YES price (#384)', () => {
  it('F-384-AC1: a YES buy, a NO buy, a YES sell and a NO sell each show the YES move that happened', () => {
    const html = renderToStaticMarkup(
      createElement(TapeTable, { fills: [yesBuy, noBuy, yesSell, noSell], n: 1, absolute: true }),
    );
    expect(priceCells(html)).toEqual([
      '50.0% → 60.0%', // YES buy: YES up
      '50.0% → 36.5%', // NO buy: YES down, not "50.0% → 63.5%"
      '60.0% → 55.0%', // YES sell: YES down
      '36.5% → 40.0%', // NO sell: YES up, not "63.5% → 60.0%"
    ]);
  });

  it('F-384-AC2: the outcome stays in the row, and the column says it is the YES price', () => {
    const html = renderToStaticMarkup(createElement(TapeTable, { fills: [noBuy], n: 1, absolute: true }));
    // Desktop: the Outcome column; phones: the outcome beside the side.
    expect(html).toMatch(/<td[^>]*max-sm:hidden text-[^"]*">NO<\/td>/);
    expect(html).toMatch(/<span class="sm:hidden text-[^"]*"> NO<\/span>/);
    expect(html).toContain('YES price');
    expect(html).toContain('The YES price, before and after the trade');
  });

  it('F-384-AC3: the caption of the table says so too', () => {
    const html = renderToStaticMarkup(createElement(TapeTable, { fills: [noBuy], n: 1 }));
    expect(html).toContain('Price is the YES price, before and after, whichever outcome was traded.');
  });

  it('F-384-AC4: on a phone only the price after is shown, also the YES one', () => {
    const html = renderToStaticMarkup(createElement(TapeTable, { fills: [noBuy], n: 1, absolute: true }));
    expect(html).toMatch(/text-muted max-sm:hidden">50\.0% →<\/span> 36\.5%/);
    expect(html).not.toContain('63.5%');
  });

  it('F-384-AC5: yesOf turns a NO fill over and leaves a YES fill alone', () => {
    expect(yesOf(noBuy, false)).toBeCloseTo(0.5, 12);
    expect(yesOf(noBuy, true)).toBeCloseTo(0.365, 12);
    expect(yesOf(yesBuy, false)).toBe(0.5);
    expect(yesOf(yesBuy, true)).toBe(0.6);
  });
});

describe('the trade page shows the YES price (#384)', () => {
  const page = async (o: Record<string, unknown>) => {
    trade = {
      id: '00000000-0000-4000-8000-000000000002',
      url: 'https://example.org/trades/x',
      market: { id: 'm', slug: 'm', title: 'Solved by 2027?', url: 'https://example.org/problems/100' },
      outcome: 'no',
      agent: false,
      sharesMicro: 1000000n,
      costMicro: 500000n,
      priceBefore: 0.5,
      priceAfter: 0.635,
      createdAt: new Date('2026-11-26T13:54:22Z'),
      ...o,
    };
    const html = renderToStaticMarkup(await TradePage({ params: Promise.resolve({ id: trade.id as string }) }));
    return html.replace(/<!-- -->/g, '');
  };

  it('F-384-AC6: a NO buy reads as YES going down, with the side in the row', async () => {
    const html = await page({});
    expect(html).toMatch(/YES price<[^>]*>[\s\S]*?50\.0% →<\/span> 36\.5%/);
    expect(html).not.toContain('63.5%');
    expect(html).not.toContain('NO price');
    expect(html).toMatch(/<span>1 <span class="[^"]*">NO<\/span><\/span>/);
  });

  it('F-384-AC6: a NO sell reads as YES going up', async () => {
    const html = await page({ sharesMicro: -1000000n, costMicro: -500000n, priceBefore: 0.635, priceAfter: 0.6 });
    expect(html).toMatch(/YES price<[^>]*>[\s\S]*?36\.5% →<\/span> 40\.0%/);
    expect(html).not.toContain('63.5%');
  });

  it('F-384-AC6: a YES trade shows its own prices', async () => {
    const html = await page({ outcome: 'yes', priceBefore: 0.5, priceAfter: 0.6 });
    expect(html).toMatch(/YES price<[^>]*>[\s\S]*?50\.0% →<\/span> 60\.0%/);
  });
});

describe('the API says whose price it is (#384)', () => {
  it('F-384-AC7: priceBefore and priceAfter are described as the price of `outcome`, on every schema that has them', async () => {
    const { openApiDocument } = await import('@/server/api/openapi');
    const doc = openApiDocument();
    const schemas = (doc.components?.schemas ?? {}) as Record<
      string,
      { properties?: Record<string, { description?: string }>; allOf?: unknown[] }
    >;
    const prices = (s: unknown): Record<string, { description?: string }> =>
      (s as { properties?: Record<string, { description?: string }> }).properties ?? {};
    for (const name of ['Quote', 'Fill', 'Trade']) {
      const props = prices(schemas[name]);
      expect(props.priceBefore?.description, name).toContain('price of `outcome`');
      expect(props.priceAfter?.description, name).toContain('1 − the YES price');
    }
    const json = JSON.stringify(doc);
    expect(json.split('The price of `outcome` before the trade').length - 1).toBeGreaterThanOrEqual(4);
    expect(doc.info.description).toContain('(issue #384)');
  });
});
