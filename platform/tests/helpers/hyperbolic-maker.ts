import { FEE_POT_TIP } from '@/lib/fee';
import type { MakerUi } from '@/lib/maker-ui';
import { registerMakerUi, unregisterMakerUi } from '@/lib/maker-ui';
import { costToMicro, microToFloat } from '@/lib/money';
import { clampPrice, type DepthModel, type PriceCurve } from '@/lib/price-curve';
import { registerMaker, unregisterMaker } from '@/server/makers';
import type { MakerState, MarketMaker } from '@/server/makers/types';

/**
 * A second market maker for tests, with a price function that is not the LMSR's (issue #408): the hyperbolic cost
 * function `C(q) = (q₀ + q₁)/2 + √((q₀ − q₁)² + s²)/2`.
 *
 * It is a cost-function maker like the LMSR, so a YES and NO pair is still worth one unit
 * (`C(q − (1, 1)) = C(q) − 1`), the pool `C(q)` always covers the best outcome (`C(q) ≥ max q`), and the most it can
 * lose is `C(0) = s/2`: the creator's collateral `K` gives `s = 2K`. But its price is `½(1 + d/√(d² + s²))` for
 * `d = q₀ − q₁`, with fatter tails than the LMSR's logistic one, its cost has no logarithm in it, and every closed
 * form a page needs is algebraic. A page or a check that quietly assumed the LMSR gives the wrong number for it.
 *
 * `hyperbolic` is the server's maker, `HYPERBOLIC_UI` the descriptor the pages read; `registerHyperbolicMaker()` registers
 * both and returns what unregisters them.
 */

export const HYPERBOLIC_TYPE = 'hyperbolic';

const cost = (q: readonly number[], s: number) => (q[0] + q[1]) / 2 + Math.hypot(q[0] - q[1], s) / 2;
/** YES price at share difference `d = q₀ − q₁`. */
const priceAt = (d: number, s: number) => (1 + d / Math.hypot(d, s)) / 2;
/** The share difference at YES price `p`: the inverse of `priceAt`. */
const diffAt = (p: number, s: number) => (s * (2 * p - 1)) / (2 * Math.sqrt(p * (1 - p)));

export const hyperbolic: MarketMaker = {
  type: HYPERBOLIC_TYPE,
  get ui() {
    return HYPERBOLIC_UI;
  },

  open: (collateralMicro) => ({ b: 2 * microToFloat(collateralMicro) }),
  stateOf: (b, sharesMicro) => ({ b, q: sharesMicro.map(microToFloat) }),

  prices(state) {
    const p = priceAt(state.q[0] - state.q[1], state.b);
    return [p, 1 - p];
  },
  yesPrice: (state) => priceAt(state.q[0] - state.q[1], state.b),
  quote(state, index, sharesMicro) {
    const after = hyperbolic.apply(state, index, sharesMicro);
    return {
      costMicro: costToMicro(cost(after.q, after.b) - cost(state.q, state.b)),
      priceBefore: hyperbolic.prices(state)[index],
      priceAfter: hyperbolic.prices(after)[index],
    };
  },
  apply(state, index, sharesMicro): MakerState {
    const q = state.q.slice();
    q[index] += microToFloat(sharesMicro);
    return { b: state.b, q };
  },

  valueMicro: (state) => cost(state.q, state.b),
  poolMicro: (state) => costToMicro(cost(state.q, state.b)),
  maxLossMicro: (b) => costToMicro(cost([0, 0], b)),
};

/** The curve of a hyperbolic market of size `s` (`markets.b`), in closed form, for the pages. */
export function hyperbolicCurve(s: number): PriceCurve {
  /** The cost of moving YES from `p` to the price at share difference `dTarget`, for a move of `shares`. */
  const move = (d: number, dTarget: number, shares: number) =>
    shares / 2 + (Math.hypot(dTarget, s) - Math.hypot(d, s)) / 2;
  return {
    betToPrice(p, q) {
      const target = clampPrice(q);
      if (Math.abs(target - p) < 1e-9) return null;
      const d = diffAt(p, s);
      const dTarget = diffAt(target, s);
      const shares = Math.abs(dTarget - d);
      return { side: target > p ? 'yes' : 'no', shares, cost: move(d, dTarget, shares) };
    },
    priceAfterSpend(p, side, spend) {
      const d = diffAt(p, s);
      const e = side === 'yes' ? d : -d;
      const r = Math.hypot(d, s);
      const den = e + 2 * spend + r;
      if (!(den > 0)) return null;
      const delta = (2 * spend * (spend + r)) / den;
      if (!(2 * spend + r - delta > 0)) return null;
      const q = priceAt(side === 'yes' ? d + delta : d - delta, s);
      return q > 0 && q < 1 ? q : null;
    },
    priceAfterShares: (p, yesShares) => priceAt(diffAt(p, s) + yesShares, s),
    sharesBetween(p, q, side) {
      const d = diffAt(q, s) - diffAt(p, s);
      return side === 'yes' ? d : -d;
    },
  };
}

const unitsOf = (collateralMicro: bigint | string) => Number(BigInt(collateralMicro)) / 1_000_000;

/** What the collateral means for trading a hyperbolic market: `s = 2K`, one share moves the odds `4(p(1−p))^1.5/s`. */
export const HYPERBOLIC_DEPTH: DepthModel = {
  about: (sizeMicro) => `FAKE-HYP-ABOUT: the collateral is half of s = ${Math.round(sizeMicro / 1_000_000)}.`,
  pointsPerShare: (collateralMicro, p = 0.5) => (200 * (p * (1 - p)) ** 1.5) / unitsOf(collateralMicro),
  priceAfterBuy: (collateralMicro, units, p = 0.5) =>
    hyperbolicCurve(2 * unitsOf(collateralMicro)).priceAfterSpend(p, 'yes', units) ?? p,
  lossShare: (winnerAt) => Math.max(0, 1 - Math.sqrt((1 - winnerAt) / winnerAt)),
};

export const HYPERBOLIC_UI: MakerUi = {
  label: 'Hyperbolic maker (fake)',
  how: 'FAKE-HYP-HOW: an algebraic curve prices every trade.',
  sizeLabel: 'curvature s',
  // It has a collateral (half of s), so it says so in the trade box, in its own words; its fee goes the same way.
  tradeLines: (m) => [{ label: 'Collateral', valueMicro: m.collateralMicro, tip: HYPERBOLIC_DEPTH.about(m.b) }],
  feeTip: FEE_POT_TIP,
  priceImpact: true,
  collateralNote: 'FAKE-HYP-NOTE: half of the curvature is the most the maker can lose.',
  collateralDepth: true,
  sharesForStake(board, index, stakeMicro, s) {
    const d = Number(board[0].sharesMicro) - Number(board[1].sharesMicro);
    const e = index === 0 ? d : -d;
    const spend = Number(stakeMicro);
    const r = Math.hypot(d, s);
    const den = e + 2 * spend + r;
    return den > 0 ? BigInt(Math.floor((2 * spend * (spend + r)) / den)) : 0n;
  },
  curve: hyperbolicCurve,
  // Not the LMSR's `b`: a test can tell which weight a forecast used.
  weight: (s) => Math.sqrt(s),
  depthModel: HYPERBOLIC_DEPTH,
};

/** Registers the maker on the server and for the pages; returns what removes it again. */
export function registerHyperbolicMaker(): () => void {
  registerMaker(hyperbolic);
  registerMakerUi(HYPERBOLIC_TYPE, HYPERBOLIC_UI);
  return () => {
    unregisterMaker(HYPERBOLIC_TYPE);
    unregisterMakerUi(HYPERBOLIC_TYPE);
  };
}
