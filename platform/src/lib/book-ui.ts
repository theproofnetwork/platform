import { FEE_POT_TIP } from '@/lib/fee';
import { buildBook, orderRoom, type Book } from '@/lib/book';
import { decodeFade, isFadeForm, positionLayerZero } from '@/lib/book-fade-params';
import { capacityOf, offersOf, quoteLayers, type Layer } from '@/lib/book-layers';
import { decodeBook } from '@/lib/book-params';
import type { DepthInput } from '@/lib/book-depth';
import { levelsOf } from '@/lib/book-levels';
import { orderCostMicro } from '@/lib/book-order';
import { leanOf, makerTotal, planOrder, type RestingOrder } from '@/lib/matching';
import type { MakerUi } from '@/lib/maker-ui';
import { bookCurve } from '@/lib/book-curve';
import { NO_DEPTH, UNPRICED, type PriceCurve } from '@/lib/price-curve';

/**
 * The book's descriptor for the pages (issue #219, `specs/market-maker.md`): what they show for a market it prices.
 * The book is the LMSR cut into levels of 0.1%: the same cash at every level boundary, a flat price inside a level, no
 * more to sell past 99% (or below 1%). Its depth is the creator's collateral, as
 * the LMSR's is.
 *
 * Its price curve (`curve`, what the trading widget stages trades with) is the LMSR's price at the position with the
 * book's own integer cost (`lib/book-curve.ts`): the curve's cost is not the book's, which is the chord of it, so the
 * LMSR's closed forms would say a number the server does not charge. The trade box asks the book itself too
 * (`sharesForStake`). What it does not give yet is the create page's slider text (`NO_DEPTH`, `collateralDepth` off).
 */

/** The books the pages built for a size, so that a trade box asking again does not build 980 levels again. */
const BUILT = new Map<string, Book>();
/** Their curves, by size: the trading widget asks for one on every render. */
const CURVES = new Map<string, PriceCurve>();

/**
 * The book of a market: from its stored text when the page has it (`Market.makerParams`: the recipe of version 2 or 3,
 * or the levels layer 0 posts after a fade), as the server builds it (`server/makers/book.ts`); else the default one
 * of size `b`. A text this page cannot read gives the default book: the order's bound still holds.
 */
function bookOf(b: number, params?: string): Book {
  const key = params ? `${b}|${params}` : String(b);
  let book = BUILT.get(key);
  if (!book) {
    try {
      if (!params) book = buildBook(b);
      else if (isFadeForm(params)) {
        const layer = decodeFade(params, b).layers[0];
        book = { b, up: layer.up, down: layer.down };
      } else book = decodeBook(params, b);
    } catch {
      book = buildBook(b);
    }
    if (BUILT.size >= 32) BUILT.delete(BUILT.keys().next().value!);
    BUILT.set(key, book);
  }
  return book;
}

/** The layers stored for a market, when there is more than one (a re-anchor or a consolidation, #219 7.1). */
const LAYERED = new Map<string, readonly Layer[] | null>();
function storedLayers(b: number, params?: string): readonly Layer[] | null {
  if (!params || !isFadeForm(params)) return null;
  const key = `${b}|${params}`;
  if (!LAYERED.has(key)) {
    let layers: readonly Layer[] | null = null;
    try {
      const decoded = decodeFade(params, b).layers;
      layers = decoded.length > 1 ? decoded : null;
    } catch {
      layers = null;
    }
    if (LAYERED.size >= 32) LAYERED.delete(LAYERED.keys().next().value!);
    LAYERED.set(key, layers);
  }
  return LAYERED.get(key)!;
}

/**
 * What the maker offers a buy of outcome `index` at the share counts `q`, and what it charges for `n` shares of it: the
 * layers' merged offers and their cost (`quoteLayers`) when the book has more than one layer, as the server prices it
 * (`server/makers/book.ts`); else the one book's levels and its cost.
 */
function makerSide(b: number, params: string | undefined, q: [bigint, bigint], index: number) {
  const direction = index === 0 ? 'up' : 'down';
  const stored = storedLayers(b, params);
  if (stored) {
    const shares = { yes: q[0], no: q[1] };
    const layers = positionLayerZero(stored, shares);
    return {
      levels: offersOf(layers, direction).map(({ sizeMicro, priceNum, priceDen }) => ({
        sizeMicro,
        priceNum,
        priceDen,
      })),
      cost: (n: bigint) => quoteLayers(0n, layers, shares, index, n).costMicro,
      room: capacityOf(layers, direction),
    };
  }
  const book = bookOf(b, params);
  return {
    levels: levelsOf(book, q[0] - q[1], direction),
    cost: (n: bigint) => orderCostMicro(book, q, index, n),
    room: orderRoom(book, q[0] - q[1], index, 'buy').room,
  };
}

/** The account a page's own order is made as: no resting order is its. */
const ME = 'me';

/**
 * The resting orders of other accounts as orders of the engine (`lib/matching.ts`), one for each level and side: the
 * depth sums them by level, and the engine takes the sum as it would the orders (same price, same cash per share).
 * The viewer's own orders are left out: an order that would meet one is refused (`self_cross`), so no stake is
 * worked out against it.
 */
function restingOthers(depth: DepthInput | undefined): RestingOrder[] {
  if (!depth) return [];
  const make = (row: DepthInput['asks'][number], action: 'sell' | 'buy', seq: number): RestingOrder => ({
    id: `${action}${row.level}`,
    accountId: 'others',
    seq: BigInt(seq),
    outcome: 'yes',
    action,
    limitTicks: row.level,
    remainingMicro: row.othersMicro,
  });
  return [
    ...depth.asks.filter((r) => r.othersMicro > 0n).map((r, i) => make(r, 'sell', i)),
    ...depth.bids.filter((r) => r.othersMicro > 0n).map((r, i) => make(r, 'buy', i + depth.asks.length)),
  ];
}

/** The shares a buy of `outcome` can meet on the resting orders: asks for YES, bids for NO. */
function meetable(others: readonly RestingOrder[], outcome: 'yes' | 'no'): bigint {
  const lean = outcome === 'yes' ? 'ask' : 'bid';
  return others.reduce((sum, o) => (leanOf(o.outcome, o.action) === lean ? sum + o.remainingMicro : sum), 0n);
}

export const BOOK_UI: MakerUi = {
  label: 'Book (the LMSR in 0.1% steps)',
  how: 'The LMSR cut into steps of 0.1%: the price is flat inside a step and the market holds the same cash as the LMSR at every step. Its depth follows from the creator’s collateral. Nothing is sold past 99% or below 1%.',
  sizeLabel: 'liquidity b',
  tradeLines: (m) => [
    {
      label: 'Collateral',
      valueMicro: m.collateralMicro,
      tip: 'The most the market maker can lose, put in by the creator. It sells in steps of 0.1% and has nothing more to sell past 99% or below 1%.',
    },
  ],
  feeTip: FEE_POT_TIP,
  priceImpact: true,
  collateralNote:
    'The collateral is the market maker’s most it can lose. A larger one makes the market deeper. When the market resolves, whatever the market maker has left after paying the winning shares comes back to you.',
  collateralDepth: false,
  // The largest number of shares the stake pays for, by the book's own integer price (the size is the market's `b`:
  // the levels the server stored were built from it). An order past the last level is not offered.
  sharesForStake(board, index, stakeMicro, b, resting, params) {
    const q: [bigint, bigint] = [BigInt(board[0]?.sharesMicro ?? 0), BigInt(board[1]?.sharesMicro ?? 0)];
    const maker = makerSide(b, params, q, index);
    const outcome = index === 0 ? 'yes' : 'no';
    const others = restingOthers(resting);
    // What the server walks: the resting orders and the maker's levels, in the engine's order (`planOrder`), the
    // maker's part priced once for all its steps and the resting orders' cash exact (`walkBook`).
    const levels = maker.levels;
    const affordable = (n: bigint): boolean => {
      try {
        const plan = planOrder(
          { accountId: ME, outcome, action: 'buy', sizeMicro: n, limitTicks: null },
          others,
          levels,
        );
        if (plan.remainingMicro > 0n) return false;
        const fromMaker = makerTotal(plan);
        let cost = fromMaker > 0n ? maker.cost(fromMaker) : 0n;
        for (const step of plan.steps) if (step.kind === 'order') cost -= step.legs.takerBalanceMicro;
        return cost <= stakeMicro;
      } catch {
        return false;
      }
    };
    let low = 0n;
    let high = maker.room + meetable(others, outcome);
    while (low < high) {
      const mid = (low + high + 1n) / 2n;
      if (affordable(mid)) low = mid;
      else high = mid - 1n;
    }
    return low;
  },
  // The LMSR's price at the position, the book's own cost (#219): book and LMSR markets of one problem stage together.
  curve(b, params) {
    // More than one layer: the page has no position to price layer 0 from (its `d` is the share counts', which the curve
    // is not given), so nothing is staged on it, as `curveOf` decides from the market's state.
    if (storedLayers(b, params)) return UNPRICED;
    const key = params ? `${b}|${params}` : String(b);
    let curve = CURVES.get(key);
    if (!curve) {
      curve = bookCurve(bookOf(b, params));
      if (CURVES.size >= 32) CURVES.delete(CURVES.keys().next().value!);
      CURVES.set(key, curve);
    }
    return curve;
  },
  weight: (b) => b,
  depthModel: NO_DEPTH,
};
