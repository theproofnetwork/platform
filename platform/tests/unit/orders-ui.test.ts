import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MarketJson } from '@/components/market-types';
import {
  cashAt,
  LEVELS,
  routeMissing,
  type BookLevelJson,
  type LimitOrderJson,
  type LimitOrderResultJson,
  type MyLimitOrderJson,
} from '@/lib/orders-client';
import {
  addShares,
  bookGuard,
  cancelledText,
  checkSize,
  clampLevel,
  crossing,
  filledPercent,
  hasBook,
  LIMIT_MESSAGES,
  holdsText,
  levelText,
  orderTitle,
  pagePath,
  placedText,
  portionOf,
  previewOf,
  readShares,
  refusalText,
  startLevel,
  stepLevel,
  yesLevelOf,
} from '@/lib/orders-ui';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => '/problems/100',
}));
const { LimitOrderForm, OrderKindSwitch } = await import('@/app/problems/[slug]/LimitOrderForm');
const { OrderRow } = await import('@/components/OpenOrders');
const { TradeBox } = await import('@/app/problems/[slug]/TradeBox');

/**
 * Issue #219: limit orders in the trade box and the open orders list. The pure parts (the levels, what is typed, what
 * crosses, what a person is told) are tested as functions; the markup, as far as a server render shows it. The routes
 * are the engine's (`lib/orders-client.ts` follows its contract); a test of them lives with the engine.
 */

const M = 1_000_000n;

// -- fixtures ---------------------------------------------------------------

const level = (l: number, maker = 0n, others = 0n, own = 0n): BookLevelJson => ({
  level: l,
  makerMicro: (maker * M).toString(),
  othersMicro: (others * M).toString(),
  ownMicro: (own * M).toString(),
});

function order(over: Partial<LimitOrderJson> = {}): LimitOrderJson {
  return {
    id: 'o1',
    marketId: 'm1',
    outcome: 'yes',
    side: 'buy',
    limitLevel: 42,
    sharesMicro: String(25n * M),
    remainingMicro: String(25n * M),
    filledMicro: '0',
    escrowMicro: String(cashAt(42, 25n * M)),
    status: 'open',
    closedFor: null,
    createdAt: '2026-12-04T10:00:00Z',
    closedAt: null,
    ...over,
  };
}

function mine(over: Partial<MyLimitOrderJson> = {}): MyLimitOrderJson {
  return {
    ...order(),
    marketSlug: 'collatz-2027',
    marketLabel: 'by 31 Jan 2027',
    marketUrl: 'https://qedmarket.example/problems/100?market=collatz-2027',
    ...over,
  };
}

function market(over: Partial<MarketJson> = {}): MarketJson {
  return {
    id: 'm1',
    slug: 'collatz-2027',
    url: 'http://test.local/problems/100?market=collatz-2027',
    kind: 'solved_by',
    problem: {
      id: 'p',
      number: 100,
      slug: 'collatz',
      title: 'Collatz',
      url: 'http://test.local/problems/100',
      tags: [],
    },
    label: 'by 31 Jan 2027',
    question: 'Collatz solved by 31 Jan 2027?',
    status: 'open',
    creatorBanned: false,
    challenge: {
      id: 'c',
      slug: 'collatz',
      title: 'Collatz',
      creatorBanned: false,
      sourceUrl: null,
      locator: { git: null, params: {} },
      snapshot: null,
      sources: null,
      createdAt: '2026-10-01T09:00:00Z',
    },
    verifier: {
      id: 'v',
      slug: 'lean',
      name: 'Lean 4',
      locator: {
        git: { repoUrl: 'https://x', commit: 'b'.repeat(40), sha256: 'e'.repeat(64) },
        folder: 'f',
        image: 'i',
      },
      official: true,
      versions: {},
    },
    dueAt: '2027-01-31T23:59:59.000Z',
    maker: 'book',
    hasBook: true,
    b: 144269504,
    collateralMicro: '100000000',
    gifted: false,
    sponsoredCollateralMicro: '0',
    creatorFeeShareBps: 0,
    outcomes: [
      { id: 'y', label: 'yes', sharesMicro: '0', price: 0.63 },
      { id: 'n', label: 'no', sharesMicro: '0', price: 0.37 },
    ],
    volumeMicro: '0',
    orderCount: 0,
    lastTradeAt: null,
    resolvedOutcome: null,
    resolvedAt: null,
    solution: null,
    resubmitUntil: null,
    createdAt: '2026-10-01T09:00:00Z',
    ...over,
  };
}

// `money()` writes a no-break space before $𝕚; the tests below write a plain one.
const sp = (s: string | null): string => (s ?? '').replaceAll(' ', ' ');
const flat = (html: string) => sp(html.replaceAll('<!-- -->', ''));
const placed = (r: LimitOrderResultJson) => sp(placedText(r));
const cancelled = (o: LimitOrderJson) => sp(cancelledText(o));
const holds = (o: Parameters<typeof holdsText>[0]) => (holdsText(o) === null ? null : sp(holdsText(o)));

// -- the levels -------------------------------------------------------------

describe('limit orders: the book levels (F-219)', () => {
  it('F-219-orders-1: a level is shown as a price the way the trade box shows prices', () => {
    expect(levelText(42)).toBe('42%');
    expect(levelText(1)).toBe('1%');
    expect(levelText(99)).toBe('99%');
  });

  it('F-219-orders-2: the stepper stays on the levels, from 1% to 99%, and stops at the ends', () => {
    expect([LEVELS.min, LEVELS.max]).toEqual([1, 99]);
    expect(stepLevel(42, 1)).toBe(43);
    expect(stepLevel(42, -1)).toBe(41);
    expect(stepLevel(99, 1)).toBe(99);
    expect(stepLevel(1, -1)).toBe(1);
    expect(clampLevel(0)).toBe(1);
    expect(clampLevel(150)).toBe(99);
    expect(clampLevel(41.6)).toBe(42);
    expect(clampLevel(Number.NaN)).toBe(1);
  });

  it('F-219-orders-3: the stepper starts on the level nearest the price shown', () => {
    expect(startLevel(0.4213)).toBe(42);
    expect(startLevel(0.63)).toBe(63);
    expect(startLevel(0.003)).toBe(1);
    expect(startLevel(0.999)).toBe(99);
  });

  it('F-219-orders-4: a NO order at a level is the other side of a YES order at 100 less', () => {
    expect(yesLevelOf('yes', 30)).toBe(30);
    expect(yesLevelOf('no', 30)).toBe(70);
  });

  it('F-219-orders-5: what the order holds is the engine’s cash, rounded up: a price a share, at the limit', () => {
    expect(cashAt(42, 25n * M)).toBe(10_500_000n);
    // 33% of 1.000001 shares is 0.33000033: rounded up to the micro-unit, as the engine escrows it.
    expect(cashAt(33, 1_000_001n)).toBe(330_001n);
    expect(cashAt(99, M)).toBe(990_000n);
  });

  it('F-219-orders-6: only a market with a book offers a limit order', () => {
    expect(hasBook(market())).toBe(true);
    expect(hasBook(market({ hasBook: false, maker: 'lmsr' }))).toBe(false);
    // A server that predates the book sends no flag.
    expect(hasBook({})).toBe(false);
  });
});

// -- the size ---------------------------------------------------------------

describe('limit orders: the size (F-219)', () => {
  it('F-219-orders-7: nothing typed is neither a size nor a problem; text is read exactly', () => {
    expect(readShares('')).toEqual({ value: null, problem: null });
    expect(readShares('25')).toEqual({ value: 25n * M, problem: null });
    expect(readShares('2.5')).toEqual({ value: 2_500_000n, problem: null });
    expect(readShares('1,000')).toEqual({ value: 1000n * M, problem: null });
    expect(readShares('abc').problem).toBeTruthy();
    expect(readShares('-3').problem).toMatch(/negative/);
  });

  it('F-219-orders-8: no size is too small or too large; only nothing typed sends nothing', () => {
    expect(checkSize('0.5', 'buy', 'yes', 0n)).toEqual({ sharesMicro: 500_000n, problem: null });
    expect(checkSize('1', 'buy', 'yes', 0n)).toEqual({ sharesMicro: M, problem: null });
    expect(checkSize('1000000', 'buy', 'yes', 0n).sharesMicro).toBe(1_000_000n * M);
    expect(checkSize('0', 'buy', 'yes', 0n)).toEqual({ sharesMicro: null, problem: null });
  });

  it('F-219-orders-9: a sale is of shares held, and says how many are', () => {
    expect(checkSize('30', 'sell', 'no', 25n * M)).toEqual({ sharesMicro: null, problem: 'You hold 25 NO.' });
    expect(checkSize('25', 'sell', 'no', 25n * M).sharesMicro).toBe(25n * M);
    // A buy is not limited by what is held.
    expect(checkSize('30', 'buy', 'no', 0n).sharesMicro).toBe(30n * M);
  });

  it('F-219-orders-10: the quick adds add to the field, a quarter and a half and all are cut off, never rounded up', () => {
    expect(addShares('', 10)).toBe('10');
    expect(addShares('2.5', 100)).toBe('102.5');
    expect(addShares('nonsense', 10)).toBe('10');
    expect(portionOf(10_333_333n, 1n)).toBe('10.33');
    expect(portionOf(10_333_333n, 2n)).toBe('5.16');
    expect(portionOf(10_333_333n, 4n)).toBe('2.58');
  });
});

// -- what crosses ------------------------------------------------------------

describe('limit orders: what crosses the book at once (F-219)', () => {
  // The book in YES terms: asks cheapest first, bids dearest first.
  const book = {
    asks: [level(43, 3n, 2n), level(46, 10n), level(60, 5n)],
    bids: [level(40, 4n, 1n), level(35, 6n)],
  };

  it('F-219-orders-11: a buy of YES meets the asks up to its limit, the cheapest first', () => {
    expect(crossing(book, { outcome: 'yes', side: 'buy', level: 45, sizeMicro: 8n * M })).toEqual({
      nowMicro: 5n * M,
      // 5 shares at 43%.
      cashMicro: 2_150_000n,
      ownYesLevel: null,
    });
    expect(crossing(book, { outcome: 'yes', side: 'buy', level: 46, sizeMicro: 8n * M }).nowMicro).toBe(8n * M);
    // Below the cheapest ask, nothing crosses: it rests.
    expect(crossing(book, { outcome: 'yes', side: 'buy', level: 42, sizeMicro: 8n * M }).nowMicro).toBe(0n);
  });

  it('F-219-orders-12: a sale of YES meets the bids down to its limit, the dearest first', () => {
    expect(crossing(book, { outcome: 'yes', side: 'sell', level: 40, sizeMicro: 9n * M }).nowMicro).toBe(5n * M);
    expect(crossing(book, { outcome: 'yes', side: 'sell', level: 35, sizeMicro: 9n * M }).nowMicro).toBe(9n * M);
    expect(crossing(book, { outcome: 'yes', side: 'sell', level: 41, sizeMicro: 9n * M }).nowMicro).toBe(0n);
  });

  it('F-219-orders-13: a NO order is read at the YES price it is the other side of', () => {
    // Buy NO at 60 is an ask for YES at 40: it meets the bids at 40 or more (5 shares here), not the asks.
    expect(crossing(book, { outcome: 'no', side: 'buy', level: 60, sizeMicro: 9n * M }).nowMicro).toBe(5n * M);
    // Sell NO at 57 is a bid for YES at 43: it meets the asks at 43 or less (5 shares).
    expect(crossing(book, { outcome: 'no', side: 'sell', level: 57, sizeMicro: 9n * M }).nowMicro).toBe(5n * M);
  });

  it('F-219-orders-14: it never crosses more than it asks for, and an empty side crosses nothing', () => {
    expect(crossing(book, { outcome: 'yes', side: 'buy', level: 99, sizeMicro: 2n * M }).nowMicro).toBe(2n * M);
    expect(
      crossing({ asks: [], bids: [] }, { outcome: 'yes', side: 'buy', level: 99, sizeMicro: 2n * M }).nowMicro,
    ).toBe(0n);
  });

  it('F-219-orders-15: it says when the order would reach one of its own, which the engine refuses', () => {
    const own = { asks: [level(43, 3n, 0n), level(44, 0n, 0n, 4n)], bids: [] };
    const reached = crossing(own, { outcome: 'yes', side: 'buy', level: 50, sizeMicro: 8n * M });
    expect(reached).toEqual({ nowMicro: 3n * M, cashMicro: 1_290_000n, ownYesLevel: 44 });
    // Not reached: the size is filled before it.
    expect(crossing(own, { outcome: 'yes', side: 'buy', level: 50, sizeMicro: 3n * M }).ownYesLevel).toBeNull();
    // Not reached: the limit stops before it.
    expect(crossing(own, { outcome: 'yes', side: 'buy', level: 43, sizeMicro: 8n * M }).ownYesLevel).toBeNull();
  });
});

// -- the preview ------------------------------------------------------------

describe('limit orders: the preview (F-219)', () => {
  const cross = (nowMicro: bigint, cashMicro = 0n, ownYesLevel: number | null = null) => ({
    nowMicro,
    cashMicro,
    ownYesLevel,
  });
  const base = { outcome: 'yes' as const, side: 'buy' as const, level: 45, sizeMicro: 10n * M };

  it('F-219-orders-16: a buy shows the most it can cost, a sale the least it brings: the order at its limit', () => {
    const buy = previewOf({ ...base, cross: null });
    expect(buy.cashLabel).toBe('Most you pay');
    expect(buy.cashMicro).toBe(cashAt(45, 10n * M));
    const sale = previewOf({ ...base, side: 'sell', cross: null });
    expect(sale.cashLabel).toBe('Least you receive');
    expect(sale.cashMicro).toBe(4_500_000n);
  });

  it('F-219-orders-17: without the book it says what is true of any order, not a guess', () => {
    const p = previewOf({ ...base, cross: null });
    expect(p.fit).toBe('unknown');
    expect(sp(p.sentence)).toBe('Buys at 45% or better; the rest stays open.');
    expect(previewOf({ ...base, side: 'sell', cross: null }).sentence).toBe(
      'Sells at 45% or better; the rest stays open.',
    );
  });

  it('F-219-orders-18: all of it crosses: it fills now, for about what the book’s levels say', () => {
    const p = previewOf({ ...base, cross: cross(10n * M, 4_300_000n) });
    expect(p.fit).toBe('now');
    expect(sp(p.sentence)).toBe('Fills now: 10 YES for ≈4.30 $𝕚.');
    expect(p.holds).toBeNull();
  });

  it('F-219-orders-19: part of it crosses: it fills in part and the rest stays open, with what the rest holds', () => {
    const p = previewOf({ ...base, cross: cross(4n * M, 1_700_000n) });
    expect(p.fit).toBe('partly');
    expect(sp(p.sentence)).toBe('Fills now: 4 of 10 YES for ≈1.70 $𝕚. Rest open at 45%.');
    // The rest of a buy holds its price at the limit.
    expect(sp(p.holds)).toBe('On hold: 2.70 $𝕚');
  });

  it('F-219-orders-20: none of it crosses: it stays open at its level', () => {
    const p = previewOf({ ...base, cross: cross(0n) });
    expect(p.fit).toBe('rests');
    expect(sp(p.sentence)).toBe('Stays open at 45%.');
  });

  it('F-219-orders-21: a sale that waits holds its shares, and a sale that fills says what it receives', () => {
    const rests = previewOf({ ...base, side: 'sell', cross: cross(0n) });
    expect(sp(rests.holds)).toBe('On hold: 10 YES');
    const fills = previewOf({ ...base, side: 'sell', cross: cross(10n * M, 4_600_000n) });
    expect(sp(fills.sentence)).toBe('Fills now: 10 YES for ≈4.60 $𝕚.');
  });

  it('F-219-orders-22: reaching its own order is said before the order, in the order’s own price', () => {
    const p = previewOf({ ...base, outcome: 'no', level: 55, cross: cross(0n, 0n, 44) });
    expect(p.fit).toBe('own');
    // YES 44% is NO 56%.
    expect(sp(p.sentence)).toContain('your own open order at 56%');
  });

  it('F-219-orders-23: the cash of what crosses is the levels’ shares at their prices, in the outcome’s own terms', () => {
    const asks = { asks: [level(40, 5n), level(50, 5n)], bids: [] };
    // Buying 8 YES: 5 at 40% and 3 at 50% is 3.50.
    expect(crossing(asks, { outcome: 'yes', side: 'buy', level: 60, sizeMicro: 8n * M }).cashMicro).toBe(3_500_000n);
    // Selling NO at a level of 40% YES is the NO price of 60%.
    expect(crossing(asks, { outcome: 'no', side: 'sell', level: 40, sizeMicro: 5n * M }).cashMicro).toBe(3_000_000n);
  });
});

// -- after the order --------------------------------------------------------

describe('limit orders: the guard of a market order on a book market (F-219)', () => {
  it('F-219-orders-45: a buy may cost 1% more than quoted and a sale may bring 1% less, rounded against the trader', () => {
    expect(bookGuard(10n * M)).toBe(10_100_000n);
    expect(bookGuard(-10n * M)).toBe(-9_900_000n);
    expect(bookGuard(0n)).toBe(0n);
    expect(bookGuard(1n)).toBe(2n);
  });
});

describe('limit orders: what the page says afterwards (F-219)', () => {
  const result = (o: LimitOrderJson, fill: LimitOrderResultJson['fill']): LimitOrderResultJson => ({
    order: o,
    fill,
    replayed: false,
  });

  it('F-219-orders-24: an order that rests says what it holds', () => {
    expect(placed(result(order(), null))).toBe('Order placed: 25 YES at 42%. On hold: 10.50 $𝕚.');
    const sale = order({ side: 'sell', escrowMicro: '0' });
    expect(placed(result(sale, null))).toBe('Order placed: 25 YES at 42%. On hold: 25 YES.');
  });

  it('F-219-orders-25: an order that fills at once says what it filled, the average price and the fee', () => {
    const filled = order({ status: 'filled', remainingMicro: '0', filledMicro: String(25n * M), escrowMicro: '0' });
    const fill = { sharesMicro: String(25n * M), costMicro: '10200000', feeMicro: '51000' };
    expect(placed(result(filled, fill))).toBe('Filled: 25 YES, avg 40.8%. Fee 0.05 $𝕚.');
    const sold = order({
      side: 'sell',
      status: 'filled',
      remainingMicro: '0',
      filledMicro: String(25n * M),
      escrowMicro: '0',
    });
    const sale = { sharesMicro: String(-25n * M), costMicro: '-10200000', feeMicro: '0' };
    expect(placed(result(sold, sale))).toBe('Filled: 25 YES, avg 40.8%.');
  });

  it('F-219-orders-26: an order that fills in part says both parts, on two lines', () => {
    const partly = order({
      remainingMicro: String(15n * M),
      filledMicro: String(10n * M),
      escrowMicro: String(cashAt(42, 15n * M)),
    });
    const fill = { sharesMicro: String(10n * M), costMicro: '4100000', feeMicro: '0' };
    expect(placed(result(partly, fill))).toBe(
      'Partially filled: 10 of 25 YES, avg 41.0%.\nOpen: 15 at 42%. On hold: 6.30 $𝕚.',
    );
  });

  it('F-219-orders-27: pairs the order closed are told', () => {
    const filled = order({
      outcome: 'no',
      status: 'filled',
      remainingMicro: '0',
      filledMicro: String(5n * M),
      escrowMicro: '0',
    });
    const fill = {
      sharesMicro: String(5n * M),
      costMicro: '2000000',
      feeMicro: '0',
      redeemedPairsMicro: String(3n * M),
      redeemPayoutMicro: String(3n * M),
    };
    expect(placed(result(filled, fill))).toContain('Closed 3 of your YES: 3.00 $𝕚.');
  });

  it('F-219-orders-28: an order whose rest was dropped at the cap on fills says so', () => {
    const dropped = order({
      status: 'cancelled',
      closedFor: 'fill_cap',
      remainingMicro: String(5n * M),
      filledMicro: String(20n * M),
      escrowMicro: '0',
    });
    const fill = { sharesMicro: String(20n * M), costMicro: '8000000', feeMicro: '0' };
    const text = placedText(result(dropped, fill));
    expect(text).toBe('Partially filled: 20 of 25 YES, avg 40.0%.\nThe rest met too many orders and was not placed.');
  });

  it('F-219-orders-29: cancelling says what came back', () => {
    expect(cancelled(order())).toBe('Cancelled. 10.50 $𝕚 released.');
    const partly = order({ remainingMicro: String(15n * M), filledMicro: String(10n * M), escrowMicro: '6300000' });
    expect(cancelled(partly)).toBe('Cancelled. 6.30 $𝕚 released.');
    expect(cancelled(order({ side: 'sell', escrowMicro: '0' }))).toBe('Cancelled. 25 YES released.');
  });
});

// -- the list ----------------------------------------------------------------

describe('limit orders: the open orders list (F-219)', () => {
  it('F-219-orders-30: an order is a level, a side and shares, and how far it is filled is a percent for a bar', () => {
    expect(orderTitle(order())).toBe('Buy 25 YES at 42%');
    expect(orderTitle(order({ side: 'sell', outcome: 'no', limitLevel: 7 }))).toBe('Sell 25 NO at 7%');
    const partly = order({ remainingMicro: String(15n * M), filledMicro: String(10n * M) });
    expect(filledPercent(partly)).toBe(40);
    expect(filledPercent(order())).toBe(0);
  });

  it('F-219-orders-31: what is still held for an open order: a buy’s money, a sale’s shares', () => {
    expect(holds(order())).toBe('10.50 $𝕚');
    expect(holds(order({ side: 'sell', escrowMicro: '0' }))).toBe('25 YES');
    expect(holds(order({ status: 'filled' }))).toBeNull();
  });

  it('F-219-orders-32: a link to a market stays on the site the page is served from', () => {
    expect(pagePath('https://qedmarket.example/problems/100?market=collatz-2027')).toBe(
      '/problems/100?market=collatz-2027',
    );
    expect(pagePath('/problems/100')).toBe('/problems/100');
  });

  it('F-219-orders-33: a row is Side, Price, Filled / Size, On hold and a Cancel button a thumb can hit', () => {
    const html = flat(
      renderToStaticMarkup(
        createElement(OrderRow, {
          order: mine({
            remainingMicro: String(15n * M),
            filledMicro: String(10n * M),
            escrowMicro: '6300000',
            problemTitle: 'Collatz',
          }),
          naming: 'problem',
          busy: false,
          onCancel() {},
        }),
      ),
    );
    expect(html).toContain('>Buy<');
    expect(html).toContain('>42%<');
    expect(html).toContain('10 / 25');
    expect(html).toContain('6.30 $𝕚');
    expect(html).toContain('Collatz · by 31 Jan 2027');
    expect(html).toContain('href="/problems/100?market=collatz-2027"');
    expect(html).toContain('aria-label="Cancel: Buy 25 YES at 42%"');
    expect(html).toContain('min-h-11');
    // A row for a market of its own names no market.
    const alone = flat(
      renderToStaticMarkup(createElement(OrderRow, { order: mine(), naming: null, busy: true, onCancel() {} })),
    );
    expect(alone).not.toContain('by 31 Jan 2027');
  });
});

// -- errors ------------------------------------------------------------------

describe('limit orders: errors as sentences (F-219)', () => {
  const refused = (code: string | null, extra: Partial<Parameters<typeof refusalText>[0]> = {}) =>
    refusalText(
      { status: 409, code, message: null, details: null, ...extra },
      { market_not_open: 'This market is not open.' },
    );

  it('F-219-orders-34: invalid_size is a size that is not above zero; no limit is named', () => {
    expect(refused('invalid_size', { status: 400 })).toBe('Enter the number of shares you want, more than 0.');
    expect(refused('invalid_size', { status: 400 })).not.toMatch(/smallest|largest/);
  });

  it('F-219-orders-35: each code of the engine has a sentence, and there is none for a cap on open orders', () => {
    expect(Object.keys(LIMIT_MESSAGES)).not.toContain('too_many_orders');
    expect(refused('self_cross')).toContain('one of your own open orders');
    expect(refused('order_not_open')).toBe('That order is already filled or cancelled.');
    expect(refused('limit_orders_unsupported')).toBe('This market has no book, so it takes no limit orders.');
    expect(refused('insufficient_balance')).toContain('puts its cost on hold');
    expect(refused('insufficient_shares')).toContain('not on hold for another open order');
    expect(refused('too_many_fills')).toContain('too many orders at once');
  });

  it('F-219-orders-36: a price outside the book is told as the book’s range; codes the order box knows come from it', () => {
    expect(
      refused('validation_error', { status: 400, details: { issues: [{ path: 'limitLevel', message: 'too big' }] } }),
    ).toBe('Pick a price from 1% to 99%.');
    expect(refused('market_not_open')).toBe('This market is not open.');
  });

  it('F-219-orders-37: a code with no sentence gives the server’s message, and only then a plain one', () => {
    expect(refused('something_new', { message: 'The book is being rebuilt.' })).toBe('The book is being rebuilt.');
    expect(refused('something_new')).toBe('Something went wrong.');
  });

  it('F-219-orders-38: a network failure says the order may have gone through; a missing route says the feature is not here', () => {
    expect(refusalText({ status: 0, code: null, message: null, details: null })).toContain(
      'may or may not have gone through',
    );
    const missing = { status: 404, code: null, message: null, details: null };
    expect(routeMissing(missing)).toBe(true);
    expect(refusalText(missing)).toBe('Limit orders are not open on this server yet.');
    // The API's own 404 is an order that is not there, not a missing route.
    expect(routeMissing({ status: 404, code: 'not_found' })).toBe(false);
  });
});

// -- the markup --------------------------------------------------------------

describe('limit orders: the form and the trade box (F-219)', () => {
  const form = (over: Partial<Parameters<typeof LimitOrderForm>[0]> = {}) =>
    flat(
      renderToStaticMarkup(
        createElement(LimitOrderForm, {
          market: market(),
          side: 'buy',
          outcome: 'yes',
          onOutcome() {},
          signedIn: true,
          positions: [],
          quickAdd: [10, 100, 500, 1000],
          onPlaced() {},
          ...over,
        }),
      ),
    );

  it('F-219-orders-39: the price is chosen on the levels, with a stepper and a slider, never typed', () => {
    const html = form();
    expect(html).toContain('for="');
    expect(html).toMatch(/<input[^>]*type="range"[^>]*min="1"[^>]*max="99"[^>]*step="1"/);
    expect(html).toContain('aria-label="Lower the price by one level"');
    expect(html).toContain('aria-label="Raise the price by one level"');
    // It starts on the level nearest the price of Yes (63%).
    expect(html).toContain('value="63"');
    expect(html).toMatch(/<output[^>]*>63%<\/output>/);
  });

  it('F-219-orders-40: the size has the trade box’s quick adds, and the controls are 44 px for a thumb', () => {
    const html = form();
    for (const n of [10, 100, 500, 1000]) expect(html).toContain(`>+${n}<`);
    expect(html.match(/min-h-11/g)!.length).toBeGreaterThanOrEqual(8);
    expect(html).toContain('>Place limit order<');
    // The sale's quick adds are shares held.
    const sell = form({
      side: 'sell',
      positions: [{ marketId: 'm1', outcome: 'yes', sharesMicro: String(8n * M) } as never],
    });
    expect(sell).toContain('>25%<');
    expect(sell).toContain('>Max<');
    expect(sell).not.toContain('>+10<');
  });

  it('F-219-orders-41: the result of an order has a live region, and the button stays focusable while it works', () => {
    const html = form();
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Place limit order/);
  });

  it('F-219-orders-42: signed out, the button is Sign in; a market that is not trading says so', () => {
    expect(form({ signedIn: false })).toContain('>Sign in<');
    expect(form({ market: market({ status: 'closed' }) })).toContain('This market isn&#x27;t trading.');
  });

  it('F-219-orders-43: the trade box offers Market | Limit on a market with a book, and nothing new on any other', () => {
    const render = (m: MarketJson) =>
      flat(
        renderToStaticMarkup(
          createElement(TradeBox, {
            market: m,
            markets: [m],
            onPick() {},
            signedIn: true,
            positions: [],
            onFilled() {},
            problemTitle: 'Collatz',
            shareUrl: 'http://test.local/problems/100',
          }),
        ),
      );
    const withBook = render(market());
    expect(withBook).toContain('aria-label="Order type"');
    expect(withBook).toMatch(/>Market<[\s\S]*>Limit</);
    // It opens on the market order, as before: the amount and the Trade button.
    expect(withBook).toContain('>Trade<');
    const without = render(market({ maker: 'lmsr', hasBook: false }));
    expect(without).not.toContain('Order type');
    expect(without).not.toContain('Limit');
  });

  it('F-219-orders-44: the switch is a labelled group of two, 44 px tall', () => {
    const html = flat(renderToStaticMarkup(createElement(OrderKindSwitch, { kind: 'limit', onChange() {} })));
    expect(html).toContain('aria-label="Order type"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('>Market<');
    expect(html).toContain('>Limit<');
  });
});
