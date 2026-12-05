import { orderRoom, type Book } from '@/lib/book';
import { BeyondBookError, orderCostMicro } from '@/lib/book-order';
import { clampPrice, type Bet, type PriceCurve } from '@/lib/price-curve';

/**
 * The book's price curve for the pages (issue #219, the Prediction tab's staged trades): what the trading widget sizes a
 * trade on a book market with (`lib/staging.ts`), so that book and LMSR markets on one problem can be staged together.
 * Pure and client-safe; floats only for display and sizing, every cost from the book's own integers.
 *
 * - **The price** is the one the book shows, the LMSR's at the position (`server/makers/book.ts`, `prices`): the
 *   position from a YES price `p` is `d = b·logit p`, and the price after a trade is `σ(d/b)` at the new position. The
 *   book reproduces the LMSR at its level boundaries, so this is the same curve.
 * - **The cost** is not the curve's: between level boundaries the book charges the chord of it, which lies above the
 *   curve, by up to a few cents on a deep market. A stage is placed with its amount plus a cent as the order's bound
 *   (`orderBound`), so a cost read off the LMSR would be refused (`slippage_exceeded`). Every cost here is the book's
 *   own (`orderCostMicro`, what the server charges, to the micro-unit), and a spend is turned into shares by searching
 *   the largest whole number of shares it pays for. Resting orders priced better than the book only make an order
 *   cheaper (they match first), so the bound holds with them too.
 * - **Its ends.** The book sells nothing past its last level (99% or 1%): a target beyond it is taken to the end, and a
 *   spend or a number of shares that goes past it has no price (`null`: "too large for this market").
 *
 * What the page does not know is a market's stored levels: it builds them from `b`, as the trade box does
 * (`BOOK_UI.sharesForStake`). A market that moved from the LMSR (its book anchored at its position) or one whose levels
 * faded differs from that in the levels next to the position or the ones withdrawn; the order's bound then refuses a
 * trade the server prices higher, and nothing is charged more than was shown.
 */

/** A pair count under every state the curve prices, so that selling shares never takes a count below zero. */
const PAIRS = 1n << 60n;

/** A cent in micro-units: what a staged amount is rounded to (`lib/staging.ts`), so what a spend may exceed the book's end by. */
const CENT = 10_000;

const logit = (x: number): number => Math.log(x / (1 - x));
const sigmoid = (y: number): number => 1 / (1 + Math.exp(-y));

export function bookCurve(book: Book): PriceCurve {
  const b = book.b;
  /** The position `d = q_yes − q_no` the YES price `p` is shown at, in micro-shares. */
  const positionOf = (p: number): number => b * logit(p);
  const priceOf = (d: number): number => sigmoid(d / b);
  /** The share counts at a position, with pairs that never run out set aside. */
  const sharesAt = (d: bigint): [bigint, bigint] => (d >= 0n ? [PAIRS + d, PAIRS] : [PAIRS, PAIRS - d]);
  /** How far an order of outcome `index` may go from `d`, buying or selling. */
  const room = (d: bigint, index: number, action: 'buy' | 'sell'): bigint => orderRoom(book, d, index, action).room;
  /** What `n` whole shares (negative: sold) of outcome `index` cost from position `d`, the server's number; `null` past the end. */
  const cost = (d: bigint, index: number, n: bigint): bigint | null => {
    try {
      return orderCostMicro(book, sharesAt(d), index, n);
    } catch (err) {
      if (err instanceof BeyondBookError) return null;
      throw err;
    }
  };
  /** The position after `n` shares of outcome `index` from `d` (YES moves it up, NO down). */
  const moved = (d: number, index: number, n: number): number => (index === 0 ? d + n : d - n);
  /** The position `p` is at, clamped to the book's ends. */
  const reachable = (from: bigint, d: number): number => {
    const up = Number(from + room(from, 0, 'buy'));
    const down = Number(from - room(from, 1, 'buy'));
    return Math.min(up, Math.max(down, d));
  };

  return {
    betToPrice(p, q): Bet | null {
      const from = positionOf(p);
      const at = BigInt(Math.round(from));
      const to = reachable(at, positionOf(clampPrice(q)));
      if (Math.abs(priceOf(to) - p) < 1e-9) return null;
      const side = to > from ? 'yes' : 'no';
      const shares = Math.abs(to - from);
      const c = cost(at, side === 'yes' ? 0 : 1, BigInt(Math.floor(shares)));
      return c === null ? null : { side, shares, cost: Number(c) };
    },

    priceAfterSpend(p, side, spend) {
      const from = positionOf(p);
      const at = BigInt(Math.round(from));
      const index = side === 'yes' ? 0 : 1;
      if (spend === 0) return p;
      if (spend > 0) {
        // The largest whole number of shares the spend pays for, at the book's own price.
        const most = room(at, index, 'buy');
        const full = cost(at, index, most);
        if (most === 0n || full === null || Number(full) < spend - CENT) return null;
        // A stage to the end is rounded to the cent, perhaps up: the rest of the book is what it buys.
        if (Number(full) <= spend) return priceOf(moved(from, index, Number(most)));
        let low = 0n;
        let high = most;
        while (low < high) {
          const mid = (low + high + 1n) / 2n;
          if (Number(cost(at, index, mid)) <= spend) low = mid;
          else high = mid - 1n;
        }
        // Half a share past the whole count, so that the shares read back from the price round down to it, not below.
        return low === 0n ? p : priceOf(moved(from, index, Number(low) + 0.5));
      }
      // A sale: the fewest shares of `side` whose proceeds are at least what is asked.
      const want = -spend;
      const most = room(at, index, 'sell');
      const full = cost(at, index, -most);
      if (most === 0n || full === null || Number(-full) < want) return null;
      let low = 1n;
      let high = most;
      while (low < high) {
        const mid = (low + high) / 2n;
        if (Number(-(cost(at, index, -mid) ?? 0n)) >= want) high = mid;
        else low = mid + 1n;
      }
      return priceOf(moved(from, index, -Number(low)));
    },

    priceAfterShares(p, yesShares) {
      const from = positionOf(p);
      const at = BigInt(Math.round(from));
      const to = from + yesShares;
      // One micro-share of slack: the position read back from a price is a float.
      if (to > Number(at + room(at, 0, 'buy')) + 1 || to < Number(at - room(at, 1, 'buy')) - 1) return null;
      return priceOf(to);
    },

    sharesBetween(p, q, side) {
      const from = positionOf(p);
      const d = reachable(BigInt(Math.round(from)), positionOf(q)) - from;
      return side === 'yes' ? d : -d;
    },
  };
}
