import { LMSR_UI } from '@/lib/lmsr-ui';
import { cost, costToTrade, prices } from '@/lib/lmsr';
import { costToMicro, microToFloat } from '@/lib/money';
import { liquidityForCollateral } from './collateral';
import type { MakerState, MarketMaker } from './types';

/**
 * The logarithmic market scoring rule, the platform's first market maker (issue #408: moved here from `engine.ts`
 * without a change in behaviour; `tests/integration/maker-parity.test.ts` holds the numbers from before the move).
 *
 * `C(q) = b · ln(Σ exp(q_i / b))`. A buy of `Δ` costs `C(q + Δ) − C(q)`, a sell is a buy of `−Δ`, the price of an
 * outcome is the softmax of `q / b`. The creator's collateral `K` is the most the maker can lose, `b · ln 2`, so
 * `b = K / ln 2` (`specs/platform.md`, AGENTS.md invariant 4). The maths is in `lib/lmsr.ts`, in floats; money is
 * rounded here, once, with `costToMicro`.
 */

export const lmsr: MarketMaker = {
  type: 'lmsr',
  ui: LMSR_UI,

  open: (collateralMicro) => ({ b: liquidityForCollateral(collateralMicro) }),
  stateOf: (b, sharesMicro) => ({ b, q: sharesMicro.map(microToFloat) }),

  prices: (state) => prices(state.q, state.b),
  yesPrice: (state) => prices(state.q, state.b)[0],
  quote(state, index, sharesMicro) {
    const delta = microToFloat(sharesMicro);
    const after = lmsr.apply(state, index, sharesMicro);
    return {
      // Rounded exactly once, here, on the way to the database.
      costMicro: costToMicro(costToTrade(state.q, index, delta, state.b)),
      priceBefore: prices(state.q, state.b)[index],
      priceAfter: prices(after.q, after.b)[index],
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
