import { buildBook, reach, yesPrices, type Book } from '@/lib/book';
import { anchorBook, anchorPoint, boundaries, type Anchor } from '@/lib/book-anchor';
import { bookValue } from '@/lib/book-order';
import { encodeAnchored, encodeRecipe } from '@/lib/book-params';
import { costToMicro } from '@/lib/money';

/**
 * How a running LMSR market moves to the book (issue #219, an admin's action): what its `maker_params` become, and
 * what the admin is told before confirming. Pure, integers for money; the server does the reads and the write
 * (`server/book-migration.ts`).
 *
 * Nothing that holds money changes: positions, balances, the share counts, the collateral, the fee pot and `b` stay as
 * they are (AGENTS.md invariants 3 and 4). The book reproduces the LMSR at its level boundaries with the same `b`
 * (`specs/market-maker.md` section 3), so only the place of one boundary has to give: the one nearest to the market's
 * position moves to it (`lib/book-anchor.ts`), and the cash at it is what the maker holds there. That cash is the
 * LMSR's, rounded up as `buildBook` rounds a boundary, unless the maker's account holds less than that (by under one
 * micro-unit, the two roundings differ): then one micro-unit less, in the maker's favour for the money check, which
 * holds the pool to the book's value from then on.
 */

/** The float slack of the money check (`server/money-check.ts`): the book's value may not be above the pool by more. */
const SLACK_MICRO = 0.0005;

export interface BookMigration {
  /** What `markets.maker_params` becomes. */
  params: string;
  /** Where the book was anchored; `null` when the position already was a boundary with the LMSR's cash (or at 50%). */
  anchor: Anchor | null;
  /** The YES price, the curve's: the same before and after (the book shows the LMSR's curve). */
  price: number;
  /**
   * The YES price of the level boundary that moved to the price, before it moved; `null` when none moved (the price was
   * on one, or a boundary was added because the nearest one was the opening one or the book's end).
   */
  snappedFrom: number | null;
  /** How far it moved, in probability (0.0005 is 0.05 points); at most half a level. 0 when none moved. */
  snap: number;
  /** What the book bids and asks for YES from the start (`null` at an end of the book). */
  bid: number | null;
  ask: number | null;
}

/** The YES price at the net position `d` of a market of size `b`: the LMSR's, `1 / (1 + e^{−d/b})`. */
export function priceAt(d: bigint, b: number): number {
  return 1 / (1 + Math.exp(-Number(d) / b));
}

/** `F(x) − F(0)` for the LMSR, written as `lib/book.ts` writes it for a boundary, so that a boundary's cash is the one it would have. */
function cashAt(x: bigint, b: number): bigint {
  const scaled = Number(x) / b;
  return costToMicro(b * (scaled + Math.log(1 + Math.exp(-scaled))) - b * Math.log(2));
}

/** The book's value of the state, with the collateral, as a float in micro-units: what the money check compares the pool with. */
function valueOf(book: Book, shares: readonly [bigint, bigint]): number {
  const v = bookValue(book, shares);
  return book.b * Math.log(2) + Number(v.whole) + Number(v.num) / Number(v.den);
}

/**
 * The migration of a market of size `b` with these share counts (YES, NO), whose maker's account holds `poolMicro` for
 * its pool (its balance less the fee pot and any escrow). Throws a `RangeError` when the book cannot take it over: the
 * price is past the book's ends (99% and 1%), or the book's value would be more than the pool.
 */
export function planBookMigration(b: number, shares: readonly [bigint, bigint], poolMicro: bigint): BookMigration {
  const book = buildBook(b);
  const [yes, no] = shares;
  const d = yes - no;
  const low = yes < no ? yes : no;
  const ends = reach(book);
  if (d > ends.up || -d > ends.down) {
    throw new RangeError('its price is past the book’s ends, 99% and 1%: the book has nothing to sell there');
  }
  const price = priceAt(d, b);
  let anchor: Anchor | null = null;
  let anchored = book;
  let snappedFrom: number | null = null;
  if (d !== 0n) {
    const x = d > 0n ? d : -d;
    let cash = cashAt(x, b);
    if (b * Math.log(2) + Number(low + cash) > Number(poolMicro) + SLACK_MICRO) cash -= 1n;
    // The boundary that moves (or none, when one is added), and the cash the book has at it now: nothing to do when
    // the position is on a boundary that has this cash already.
    const side = boundaries(d > 0n ? book.up : book.down);
    const { index, insert } = anchorPoint(side.at, x);
    if (insert || side.at[index] !== x || side.cash[index] !== cash) {
      anchor = { d, cash };
      anchored = anchorBook(book, anchor);
      if (!insert && side.at[index] !== x) snappedFrom = priceAt(d > 0n ? side.at[index] : -side.at[index], b);
    }
  }
  const value = valueOf(anchored, shares);
  if (value > Number(poolMicro) + SLACK_MICRO) {
    throw new RangeError(`the book needs ${value.toFixed(3)} micro-units, its maker holds ${poolMicro}`);
  }
  return {
    params: anchor ? encodeAnchored(anchor) : encodeRecipe(),
    anchor,
    price,
    snappedFrom,
    snap: snappedFrom === null ? 0 : Math.abs(price - snappedFrom),
    ...yesPrices(anchored, d),
  };
}
