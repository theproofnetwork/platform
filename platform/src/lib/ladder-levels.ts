import type { Ladder } from '@/lib/ladder';
import type { MakerLevel } from '@/lib/matching';

/**
 * The ladder's rungs as the levels an order meets (issue #219, `lib/matching.ts`): what the ladder offers from its
 * position `d`, in YES terms, best price first. Pure integer arithmetic on the stored rungs.
 *
 * The YES price along the position runs from the lowest NO rung's to the highest YES rung's: a rung above the opening
 * position sells YES at `cost / size`, a rung below it sells NO at `cost / size`, which is YES at `1 − cost / size`.
 * Moving up from `d` takes the rungs above it (a partly filled one for what is left of it) at rising YES prices, and moving
 * down takes the rungs at or below it, those the position has filled, back toward the opening position and past it, at
 * falling prices. A filled rung is a bid for the same shares at the same price, so the walk down is the same rungs.
 */

type Direction = 'up' | 'down';

interface Stretch {
  /** The position range the rung spans, `lo < hi`. */
  readonly lo: bigint;
  readonly hi: bigint;
  /** The YES price as the fraction `num / den`. */
  readonly num: bigint;
  readonly den: bigint;
}

/** Every rung in position order, from the far NO end to the far YES end, with its YES price. */
function stretches(ladder: Ladder): Stretch[] {
  const out: Stretch[] = [];
  let at = 0n;
  for (const rung of ladder.down) {
    out.unshift({ lo: -(at + rung.size), hi: -at, num: rung.size - rung.cost, den: rung.size });
    at += rung.size;
  }
  at = 0n;
  for (const rung of ladder.up) {
    out.push({ lo: at, hi: at + rung.size, num: rung.cost, den: rung.size });
    at += rung.size;
  }
  return out;
}

/**
 * The levels from the position `d` (net YES shares sold, negative for NO), in the direction a taker moves it: `up` for
 * a buy of YES or a sale of NO, `down` for a sale of YES or a buy of NO. Empty at the end of the ladder.
 */
export function levelsOf(ladder: Ladder, d: bigint, direction: Direction): MakerLevel[] {
  const all = stretches(ladder);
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
