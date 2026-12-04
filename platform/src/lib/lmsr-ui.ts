import { sharesForCost } from '@/lib/lmsr';
import { FEE_POT_TIP } from '@/lib/fee';
import { LMSR_DEPTH, lmsrCurve } from '@/lib/lmsr-curve';
import type { MakerUi } from '@/lib/maker-ui';

/**
 * The LMSR's descriptor for the pages (issue #408): what they show for a market it prices, and the closed forms they
 * size trades with. It and `server/makers/lmsr.ts` are the only places that import the LMSR's maths (a test lists
 * them): every other page asks `makerUi(type)`.
 */

/** The LMSR: one curve prices every order; its depth is the collateral (`b = collateral / ln 2`). */
export const LMSR_UI: MakerUi = {
  label: 'Automated market maker (LMSR)',
  how: 'One curve prices every trade: the more a trade moves the odds, the more it costs. Its depth follows from the creator’s collateral.',
  sizeLabel: 'liquidity b',
  // The market's collateral, in the trade box: the most the maker can lose (the market's `b` follows from it).
  tradeLines: (m) => [{ label: 'Collateral', valueMicro: m.collateralMicro, tip: LMSR_DEPTH.about(m.b) }],
  feeTip: FEE_POT_TIP,
  priceImpact: true,
  collateralNote:
    'The collateral is the market maker’s most it can lose. A larger one makes the market deeper: the odds move less per trade. When the market resolves, whatever the market maker has left after paying the winning shares comes back to you.',
  collateralDepth: true,
  sharesForStake: (board, index, stakeMicro, b) =>
    BigInt(
      Math.floor(
        sharesForCost(
          board.map((o) => Number(o.sharesMicro)),
          index,
          Number(stakeMicro),
          b,
        ),
      ),
    ),
  curve: lmsrCurve,
  // A price in a deeper market has more behind it (#386): the forecast weighs a market by its liquidity `b`.
  weight: (b) => b,
  depthModel: LMSR_DEPTH,
};
