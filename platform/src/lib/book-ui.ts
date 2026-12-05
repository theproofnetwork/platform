import { FEE_POT_TIP } from '@/lib/fee';
import { buildBook, orderRoom, type Book } from '@/lib/book';
import { orderCostMicro } from '@/lib/book-order';
import type { MakerUi } from '@/lib/maker-ui';
import { bookCurve } from '@/lib/book-curve';
import { NO_DEPTH, type PriceCurve } from '@/lib/price-curve';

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
const BUILT = new Map<number, Book>();
/** Their curves, by size: the trading widget asks for one on every render. */
const CURVES = new Map<number, PriceCurve>();

function bookOf(b: number): Book {
  let book = BUILT.get(b);
  if (!book) {
    book = buildBook(b);
    if (BUILT.size >= 32) BUILT.delete(BUILT.keys().next().value!);
    BUILT.set(b, book);
  }
  return book;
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
  sharesForStake(board, index, stakeMicro, b) {
    const book = bookOf(b);
    const q: [bigint, bigint] = [BigInt(board[0]?.sharesMicro ?? 0), BigInt(board[1]?.sharesMicro ?? 0)];
    const affordable = (n: bigint): boolean => {
      try {
        return orderCostMicro(book, q, index, n) <= stakeMicro;
      } catch {
        return false;
      }
    };
    let low = 0n;
    let high = orderRoom(book, q[0] - q[1], index, 'buy').room;
    while (low < high) {
      const mid = (low + high + 1n) / 2n;
      if (affordable(mid)) low = mid;
      else high = mid - 1n;
    }
    return low;
  },
  // The LMSR's price at the position, the book's own cost (#219): book and LMSR markets of one problem stage together.
  curve(b) {
    let curve = CURVES.get(b);
    if (!curve) {
      curve = bookCurve(bookOf(b));
      if (CURVES.size >= 32) CURVES.delete(CURVES.keys().next().value!);
      CURVES.set(b, curve);
    }
    return curve;
  },
  weight: (b) => b,
  depthModel: NO_DEPTH,
};
