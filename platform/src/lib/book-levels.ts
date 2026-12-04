import type { Book } from '@/lib/book';
import type { MakerLevel } from '@/lib/matching';

/**
 * The book's levels as the levels an order meets (issue #219, `lib/matching.ts`): what the book offers from its
 * position `d`, in YES terms, best price first. Pure integer arithmetic on the stored levels.
 *
 * The YES price along the position runs from the lowest NO level's to the highest YES level's: a level above the opening
 * position sells YES at `cost / size`, a level below it sells NO at `cost / size`, which is YES at `1 − cost / size`.
 * Moving up from `d` takes the levels above it (a partly filled one for what is left of it) at rising YES prices, and moving
 * down takes the levels at or below it, those the position has filled, back toward the opening position and past it, at
 * falling prices. A filled level is a bid for the same shares at the same price, so the walk down is the same levels.
 */

type Direction = 'up' | 'down';

interface Stretch {
  /** The position range the level spans, `lo < hi`. */
  readonly lo: bigint;
  readonly hi: bigint;
  /** The YES price as the fraction `num / den`. */
  readonly num: bigint;
  readonly den: bigint;
}

/** Every level in position order, from the far NO end to the far YES end, with its YES price. */
function stretches(book: Book): Stretch[] {
  const out: Stretch[] = [];
  let at = 0n;
  for (const level of book.down) {
    out.unshift({ lo: -(at + level.size), hi: -at, num: level.size - level.cost, den: level.size });
    at += level.size;
  }
  at = 0n;
  for (const level of book.up) {
    out.push({ lo: at, hi: at + level.size, num: level.cost, den: level.size });
    at += level.size;
  }
  return out;
}

/**
 * The levels from the position `d` (net YES shares sold, negative for NO), in the direction a taker moves it: `up` for
 * a buy of YES or a sale of NO, `down` for a sale of YES or a buy of NO. Empty at the end of the book.
 */
export function levelsOf(book: Book, d: bigint, direction: Direction): MakerLevel[] {
  const all = stretches(book);
  const levels: MakerLevel[] = [];
  if (direction === 'up') {
    for (const s of all) {
      if (s.hi <= d) continue;
      levels.push({ sizeMicro: s.hi - (s.lo > d ? s.lo : d), priceNum: s.num, priceDen: s.den });
    }
  } else {
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const s = all[i];
      if (s.lo >= d) continue;
      levels.push({ sizeMicro: (s.hi < d ? s.hi : d) - s.lo, priceNum: s.num, priceDen: s.den });
    }
  }
  return levels;
}
