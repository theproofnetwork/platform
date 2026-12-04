import { FEE_POT_TIP } from '@/lib/fee';
import { buildLadder, reach, type Ladder } from '@/lib/ladder';
import { orderCostMicro } from '@/lib/ladder-order';
import type { MakerUi } from '@/lib/maker-ui';
import { NO_DEPTH, UNPRICED } from '@/lib/price-curve';

/**
 * The ladder's descriptor for the pages (issue #219, `specs/market-maker.md`): what they show for a market it prices.
 * The ladder is the LMSR cut into 1% rungs: the same cash at every rung boundary, a flat price inside a rung, and no
 * more to sell past 99% (or below 1%). Its depth is the creator's collateral, as the LMSR's is.
 *
 * What it does not give the pages yet: closed forms for the price curve (`curve` is `UNPRICED`: the trading widget
 * stages no trade on a ladder market) and for the create page's slider text (`NO_DEPTH`, `collateralDepth` off).
 * The curve's cost is not the ladder's, which is the chord of it, so the LMSR's closed forms would say a number the
 * server does not charge. The trade box asks the ladder itself, in integers (`sharesForStake`).
 */

/** The ladders the pages built for a size, so that a trade box asking again does not build 98 rungs again. */
const BUILT = new Map<number, Ladder>();

function ladderOf(b: number): Ladder {
  let ladder = BUILT.get(b);
  if (!ladder) {
    ladder = buildLadder(b);
    if (BUILT.size >= 32) BUILT.delete(BUILT.keys().next().value!);
    BUILT.set(b, ladder);
  }
  return ladder;
}

export const LADDER_UI: MakerUi = {
  label: 'Ladder (the LMSR in 1% steps)',
  how: 'The LMSR cut into 1% steps: the price is flat inside a step and the market holds the same cash as the LMSR at every step. Its depth follows from the creator’s collateral. Nothing is sold past 99% or below 1%.',
  sizeLabel: 'liquidity b',
  tradeLines: (m) => [
    {
      label: 'Collateral',
      valueMicro: m.collateralMicro,
      tip: 'The most the market maker can lose, put in by the creator. It sells in 1% steps and has nothing more to sell past 99% or below 1%.',
    },
  ],
  feeTip: FEE_POT_TIP,
  priceImpact: true,
  collateralNote:
    'The collateral is the market maker’s most it can lose. A larger one makes the market deeper. When the market resolves, whatever the market maker has left after paying the winning shares comes back to you.',
  collateralDepth: false,
  // The largest number of shares the stake pays for, by the ladder's own integer price (the size is the market's `b`:
  // the rungs the server stored were built from it). An order past the last rung is not offered.
  sharesForStake(board, index, stakeMicro, b) {
    const ladder = ladderOf(b);
    const q: [bigint, bigint] = [BigInt(board[0]?.sharesMicro ?? 0), BigInt(board[1]?.sharesMicro ?? 0)];
    const { up, down } = reach(ladder);
    const affordable = (n: bigint): boolean => {
      try {
        return orderCostMicro(ladder, q, index, n) <= stakeMicro;
      } catch {
        return false;
      }
    };
    let low = 0n;
    let high = up + down;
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
