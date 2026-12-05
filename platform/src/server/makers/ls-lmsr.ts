import { LS_LMSR_UI } from '@/lib/ls-lmsr-ui';
import {
  inventoryAfter,
  LS_LMSR_TYPE,
  marginalPrices,
  marks,
  poolValue,
  tradeCost,
  type OutcomeIndex,
} from '@/lib/ls-lmsr';
import { costToMicro } from '@/lib/money';
import { liquidityForCollateral } from './collateral';
import type { MakerState, MarketMaker } from './types';

const inventory = (state: MakerState) => [state.q[0], state.q[1]] as const;

export const lsLmsr: MarketMaker = {
  type: LS_LMSR_TYPE,
  ui: LS_LMSR_UI,
  redeemsPairs: false,

  open: (collateralMicro) => ({ b: liquidityForCollateral(collateralMicro) }),
  stateOf: (b, sharesMicro) => ({ b, q: sharesMicro.map(Number) }),

  prices: (state) => [...marks(inventory(state), state.b)],
  marginalPrices: (state) => marginalPrices(inventory(state), state.b),
  yesPrice: (state) => marks(inventory(state), state.b)[0],
  quote(state, index: OutcomeIndex, sharesMicro) {
    const q = inventory(state);
    const delta = Number(sharesMicro);
    const after = inventoryAfter(q, index, delta);
    return {
      costMicro: costToMicro(tradeCost(q, index, delta, state.b)),
      priceBefore: marks(q, state.b)[index],
      priceAfter: marks(after, state.b)[index],
    };
  },
  apply: (state, index: OutcomeIndex, sharesMicro) => ({
    b: state.b,
    q: [...inventoryAfter(inventory(state), index, Number(sharesMicro))],
  }),

  valueMicro: (state) => poolValue(inventory(state), state.b),
  poolMicro: (state) => costToMicro(poolValue(inventory(state), state.b)),
  maxLossMicro: (b) => costToMicro(poolValue([0, 0], b)),
};
