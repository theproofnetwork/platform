import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { marketHasBook, toBookView } from '@/lib/book-view';
import { makerInfo } from '@/lib/book-view';
import { depthRows } from '@/lib/book-depth';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {}, push() {} }), usePathname: () => '/' }));
const { BookDepth, BookDepthView, bookLines } = await import('@/app/problems/[slug]/BookDepth');

const level = (n: number, others: string) => ({ level: n, makerMicro: '5000000', othersMicro: others, ownMicro: '0' });
const view = toBookView({
  marketId: 'm1',
  hasBook: true,
  asks: [level(51, '0'), level(52, '3000000')],
  bids: [level(49, '2000000'), level(48, '0')],
});

describe('F-219-book-render: the book is drawn for a book market that carries the ticker fields', () => {
  const market = {
    id: 'm1',
    maker: 'book',
    hasBook: true,
    bestBid: 0.49,
    bestAsk: 0.51,
    spread: 0,
    mid: 0.5,
    makerState: undefined,
    outcomes: [
      { label: 'yes', price: 0.5 },
      { label: 'no', price: 0.5 },
    ],
  };

  it('the section is there from the first render, and reads the book', () => {
    expect(marketHasBook(market)).toBe(true);
    const html = renderToStaticMarkup(createElement(BookDepth, { market, tick: 1 }));
    expect(html).toContain('aria-label="The book"');
  });

  it('a read book shows its rows, the spread and the last price', () => {
    const html = renderToStaticMarkup(
      createElement(BookDepthView, { view, failed: false, maker: makerInfo(undefined), price: 0.5 }),
    );
    expect(html).toContain('aria-label="Yes book"');
    expect(html).toContain('52%');
    expect(html).toContain('Spread');
  });

  it('shows every price level in one scrollable Book tab with one full-row button per level', () => {
    const manyLevels = toBookView({
      marketId: 'm1',
      hasBook: true,
      asks: Array.from({ length: 10 }, (_, i) => level(51 + i, '0')),
      bids: Array.from({ length: 10 }, (_, i) => level(49 - i, '0')),
    });
    const props = { view: manyLevels, failed: false, maker: makerInfo(undefined), onPick: vi.fn() };
    const html = renderToStaticMarkup(createElement(BookDepthView, { ...props, inTab: true }));
    const buttons = [...html.matchAll(/<button[^>]*aria-label="(?:Buy|Sell) YES at [^"]+"[^>]*>/g)];
    expect(buttons).toHaveLength(20);
    expect(buttons.every(([button]) => button.includes('after:inset-0'))).toBe(true);
    expect(html).toContain('aria-label="Order book levels"');
    expect(html).not.toContain('Full book');
    const standard = renderToStaticMarkup(createElement(BookDepthView, props));
    expect(standard).toContain('Full book');
    expect(standard).not.toContain('after:inset-0');
  });
});

describe('F-219-book-render: the book shows when the market is chosen by ?market=', () => {
  const lmsr = { id: 'a', status: 'open', maker: 'lmsr', hasBook: false };
  const book = { id: 'b', status: 'open', maker: 'book', hasBook: true };
  const markets = [lmsr, book, { id: 'c', status: 'open', maker: 'lmsr', hasBook: false }];

  it('the trade market is the chosen one, and it has a book', async () => {
    const { pickedMarket } = await import('@/components/market-types');
    const picked = pickedMarket(markets as never, 'b');
    const tradeMarket = (picked && markets.find((m) => m.id === picked.id)) ?? markets[0];
    expect(tradeMarket.id).toBe('b');
    expect(marketHasBook(tradeMarket)).toBe(true);
  });
});

describe('F-219-book-pinned: the viewer own levels beyond the near rows stay in sight', () => {
  const M = 1_000_000n;
  const lv = (n: number, others = 0n, own = 0n) => ({
    level: n,
    makerMicro: 5n * M,
    othersMicro: others,
    ownMicro: own,
  });
  const bids = (own: number | null, other: number | null) =>
    Array.from({ length: 20 }, (_, i) => 49 - i).map((n) => lv(n, n === other ? 9n * M : 0n, n === own ? 3n * M : 0n));
  const rowsOf = (lines: { kind: string }[]) => lines.filter((l) => l.kind === 'row').length;

  it('an own order at level 30 is pinned after a gap row, below the five near rows', () => {
    const { bids: shown } = bookLines(depthRows({ asks: [], bids: bids(30, null) }), 5);
    expect(shown.map((l) => l.kind)).toEqual(['row', 'row', 'row', 'row', 'row', 'gap', 'row']);
    const last = shown[6];
    expect(last.kind === 'row' && last.r.row.from).toBe(30);
  });

  it('an order of someone else that deep is not pinned, and an own order near the price needs no gap', () => {
    expect(bookLines(depthRows({ asks: [], bids: bids(null, 30) }), 5).bids).toHaveLength(5);
    expect(bookLines(depthRows({ asks: [], bids: bids(47, null) }), 5).bids).toHaveLength(5);
  });

  it('the full book lists every level', () => {
    const { bids: all } = bookLines(depthRows({ asks: [], bids: bids(30, null) }), Infinity);
    expect(rowsOf(all)).toBe(20);
    expect(all.some((l) => l.kind === 'gap')).toBe(false);
  });
});
