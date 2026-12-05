import type { Book, Level } from '@/lib/book';

/**
 * A book moved under a market that already traded (issue #219, the migration of an LMSR market to the book). Pure
 * and client-safe, integers only.
 *
 * A market opened on the LMSR has a position `d = q_yes − q_no` anywhere, usually between two of the book's level
 * boundaries. The book's cash there is the chord through the boundaries, which lies above the LMSR's curve, so the
 * maker's account (the LMSR's `C(q)`, rounded up) would hold a little less than the book needs. Positions, balances and
 * the shares outstanding must not change, so `d` stays where it is; the book moves instead: the level boundary nearest
 * to `d` on its side moves to `d`, and the cash at it becomes what the maker holds there. The two levels either side
 * of it change size (by at most half a level, 0.05 points of price with the default step) and so their prices change a
 * little; every other level is the one the market would have opened with. Two boundaries never move: the opening one
 * (0, where the two sides meet) and the last one (the book's end, 99% or 1%); when one of them is the nearest, a
 * boundary is added at `d` instead and the level it is in splits in two. The cash at every other boundary is still the
 * LMSR's, so the loss bound `b·ln 2` holds as for a book that opened so.
 */

/** Where the book is anchored: the position `d` (signed, YES positive) and the cash at it, with pairs set aside. */
export interface Anchor {
  readonly d: bigint;
  readonly cash: bigint;
}

/** The boundaries of one side, from the opening position (0, cash 0) outward, and the cash at each. */
export function boundaries(levels: readonly Level[]): { at: bigint[]; cash: bigint[] } {
  const at = [0n];
  const cash = [0n];
  for (const level of levels) {
    at.push(at[at.length - 1] + level.size);
    cash.push(cash[cash.length - 1] + level.cost);
  }
  return { at, cash };
}

/**
 * What anchoring at `x > 0` does to a side with these boundaries: the boundary at `index` moves to `x` (`insert`
 * false; it may already be there), or a new one is put in at `index`, between the two around `x` (`insert` true).
 * `x` past the last boundary is out of the book (`RangeError`).
 */
export function anchorPoint(at: readonly bigint[], x: bigint): { index: number; insert: boolean } {
  if (x <= 0n) throw new RangeError('book anchor: the position must be away from the opening one');
  const last = at.length - 1;
  let k = 1;
  while (k <= last && at[k] < x) k += 1;
  if (k > last) throw new RangeError('book anchor: the position is past the last level of the book');
  // `at[k − 1] < x <= at[k]`.
  if (at[k] === x) return { index: k, insert: false };
  const nearer = x - at[k - 1] < at[k] - x ? k - 1 : k;
  if (nearer === 0 || nearer === last) return { index: k, insert: true };
  return { index: nearer, insert: false };
}

/**
 * The book anchored at `anchor.d` with `anchor.cash` the cash there ({@link anchorPoint}). Throws a `RangeError` when
 * that gives a level that is not one (no share, a negative cost, a price above 1).
 */
export function anchorBook(book: Book, anchor: Anchor): Book {
  if (anchor.d === 0n) throw new RangeError('book anchor: the opening position is always a boundary');
  const side = anchor.d > 0n ? 'up' : 'down';
  const x = anchor.d > 0n ? anchor.d : -anchor.d;
  const { at, cash } = boundaries(book[side]);
  const { index, insert } = anchorPoint(at, x);
  at.splice(index, insert ? 0 : 1, x);
  cash.splice(index, insert ? 0 : 1, anchor.cash);
  const levels: Level[] = [];
  for (let i = 1; i < at.length; i += 1) {
    const size = at[i] - at[i - 1];
    const cost = cash[i] - cash[i - 1];
    if (size < 1n || cost < 0n || cost > size) {
      throw new RangeError(`book anchor: level ${i - 1} would hold ${size} micro-shares for ${cost}`);
    }
    levels.push({ size, cost });
  }
  return { ...book, [side]: levels };
}
