import { FEE_POT_TIP } from './fee';
import {
  inventoryAfter,
  liquidity,
  LS_LMSR_ALPHA,
  marks,
  sharesForAmount,
  tradeCost,
  type Inventory,
  type OutcomeIndex,
} from './ls-lmsr';
import type { MakerUi } from './maker-ui';
import { clampPrice, NO_DEPTH, type PriceCurve } from './price-curve';

const indexOf = (side: 'yes' | 'no'): OutcomeIndex => (side === 'yes' ? 0 : 1);
const inventory = (board?: readonly { sharesMicro: string | bigint }[]): Inventory => [
  Number(board?.[0]?.sharesMicro ?? 0),
  Number(board?.[1]?.sharesMicro ?? 0),
];

function curve(b: number, q: Inventory): PriceCurve {
  // For a signed trade d, logit(p') = (q_yes - q_no ± d) / (liquidity(q) + alpha * d).
  const sharesBetween: PriceCurve['sharesBetween'] = (_p, target, side) => {
    const logOdds = Math.log(target / (1 - target));
    const direction = side === 'yes' ? 1 : -1;
    const denominator = direction - LS_LMSR_ALPHA * logOdds;
    if (denominator * direction <= 0) return null;
    return (liquidity(q, b) * logOdds - (q[0] - q[1])) / denominator;
  };
  const tradeShares: NonNullable<PriceCurve['tradeShares']> = (side, delta) => {
    const index = indexOf(side);
    const after = inventoryAfter(q, index, delta);
    if (after[index] < 0) return null;
    return { price: marks(after, b)[0], cost: tradeCost(q, index, delta, b), curve: curve(b, after) };
  };
  const sharesForSpend = (side: 'yes' | 'no', amount: number) => sharesForAmount(q, indexOf(side), amount, b);
  return {
    sharesBetween,
    tradeShares,
    sharesForSpend,
    betToPrice(p, target) {
      const price = clampPrice(target);
      if (Math.abs(price - p) < 1e-9) return null;
      const side = price > p ? 'yes' : 'no';
      const shares = sharesBetween(p, price, side);
      return shares === null ? null : { side, shares, cost: tradeCost(q, indexOf(side), shares, b) };
    },
    priceAfterSpend(_p, side, amount) {
      const shares = sharesForSpend(side, amount);
      return shares === null ? null : (tradeShares(side, shares)?.price ?? null);
    },
    priceAfterShares: (_p, shares) => tradeShares('yes', shares)?.price ?? null,
  };
}

export const LS_LMSR_UI: MakerUi = {
  label: 'Liquidity-sensitive LMSR',
  how: 'At the same odds, trades move the market less when more shares are outstanding. Trade quotes include the market maker’s markup.',
  sizeLabel: 'opening liquidity b',
  tradeLines: (m) => [
    {
      label: 'Collateral',
      valueMicro: m.collateralMicro,
      tip: 'The most the market maker can lose. More collateral gives the market more opening liquidity.',
    },
  ],
  redeemsPairs: false,
  feeTip: FEE_POT_TIP,
  priceImpact: true,
  collateralNote:
    'Your collateral sets the opening liquidity and caps the market maker’s loss. You receive the pool left after the winning shares are paid.',
  collateralDepth: false,
  sharesForStake: (board, index, stakeMicro, b) =>
    BigInt(sharesForAmount(inventory(board), index as OutcomeIndex, Number(stakeMicro), b) ?? 0),
  curve: (b, board) => curve(b, inventory(board)),
  weight: (b) => b,
  depthModel: NO_DEPTH,
};
