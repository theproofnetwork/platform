import { FEE_POT_TIP } from '@/lib/fee';
import { buildBook, orderRoom, type Book } from '@/lib/book';
import { orderCostMicro } from '@/lib/book-order';
import type { MakerUi } from '@/lib/maker-ui';
import { NO_DEPTH, UNPRICED } from '@/lib/price-curve';

/**
 * The book's descriptor for the pages (issue #219, `specs/market-maker.md`): what they show for a market it prices.
 * The book is the LMSR cut into levels of 0.1%: the same cash at every level boundary, a flat price inside a level, no
 * more to sell past 99% (or below 1%), and at most 250 levels for one order. Its depth is the creator's collateral, as
 * the LMSR's is.
 *
 * What it does not give the pages yet: closed forms for the price curve (`curve` is `UNPRICED`: the trading widget
 * stages no trade on a book market) and for the create page's slider text (`NO_DEPTH`, `collateralDepth` off).
 * The curve's cost is not the book's, which is the chord of it, so the LMSR's closed forms would say a number the
 * server does not charge. The trade box asks the book itself, in integers (`sharesForStake`).
 */

/** The books the pages built for a size, so that a trade box asking again does not build 980 levels again. */
const BUILT = new Map<number, Book>();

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
  how: 'The LMSR cut into steps of 0.1%: the price is flat inside a step and the market holds the same cash as the LMSR at every step. Its depth follows from the creator’s collateral. Nothing is sold past 99% or below 1%, and one order takes at most 250 steps (25 points of price).',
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
  // the levels the server stored were built from it). An order past the last level, or past the cap of levels for
  // one order, is not offered.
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
  curve: () => UNPRICED,
  weight: (b) => b,
  depthModel: NO_DEPTH,
};
