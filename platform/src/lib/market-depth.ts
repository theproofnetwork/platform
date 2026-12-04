import type { DepthModel } from './price-curve';
import { MICRO_PER_UNIT } from './money';

/**
 * What a market's creator may choose, and how its depth is told (issue #386). Pure and client-safe: the create page's
 * slider reads it, the engine checks with it.
 *
 * What the collateral means for trading is the market maker's (issue #408): the LMSR's `b = K / ln 2` and its closed
 * forms are in `lib/lmsr-curve.ts` and reach the pages as the descriptor's `depthModel` (`lib/maker-ui.ts`). What is
 * here is the same for every maker: the platform's limit, the slider's step, and how a number is written.
 */

/**
 * The most a creator may put into one market: 500 units, half of what a new account holds (#219, #398). A constant,
 * raised in code when the platform is ready for more: a creator who puts in 1,000 and sees the winner end at 90%
 * loses 848 of it.
 */
export const MAX_MARKET_COLLATERAL_MICRO = 500n * MICRO_PER_UNIT;

/** The slider moves in steps of this many units, from the minimum. */
export const COLLATERAL_STEP_UNITS = 10;

/**
 * What the hover on a market's collateral says (the trade box's collateral line): what the collateral is, how it fixes
 * `b` (in units), and that a larger one is a deeper market.
 */
export function collateralHint(sizeMicro: number): string {
  return `The market maker’s collateral: the most it can lose, b · ln 2, with b = ${Math.round(sizeMicro / 1_000_000)}. A larger one is a deeper market.`;
}

/** The spend the page shows next to "one share", for comparison: a small buy. */
export const SAMPLE_BUY_UNITS = 10;

/** "0.17" or, for a deep market, "0.017": two significant digits, never "0.00". */
export function pointsText(points: number): string {
  if (!(points > 0)) return '0';
  const digits = points >= 1 ? 1 : 1 - Math.floor(Math.log10(points));
  return points.toFixed(Math.min(digits, 4));
}

/** "53.4%": a price to a tenth of a point. */
export function oddsText(p: number): string {
  return `${(p * 100).toFixed(1)}%`;
}

/**
 * What a chosen collateral means for trading, in words, by the maker's `DepthModel`: how far one share moves the odds
 * at 50%, and what a 10-unit buy does from 50%. The create page shows it beside the slider.
 */
export function depthSummary(model: DepthModel, collateralMicro: bigint | string): { share: string; buy: string } {
  return {
    share: `${pointsText(model.pointsPerShare(collateralMicro))} points`,
    buy: oddsText(model.priceAfterBuy(collateralMicro, SAMPLE_BUY_UNITS)),
  };
}
