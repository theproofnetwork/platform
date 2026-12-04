import { priceAfterSpend } from './forecast';
import { MICRO_PER_UNIT, MICRO_PER_UNIT_NUMBER } from './money';

/**
 * How deep a market is, and what its creator may choose (issue #386). Pure and client-safe: the create page's
 * slider and the trade box's collateral line read it, the engine checks with it.
 *
 * The market maker's collateral `K` is the most it can lose, `b · ln 2`, so `b = K / ln 2`: a larger collateral
 * is a deeper market, and one share or one unit spent moves the odds less (`p(1−p)/b` per share at price `p`).
 * The creator puts all of `K` at risk and gets back what the maker did not lose (the engine's `resolve`).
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

/** `b` in units (not micro-units) for a collateral in micro-units: `K / ln 2`. */
export function liquidityUnits(collateralMicro: bigint | string): number {
  return Number(BigInt(collateralMicro)) / MICRO_PER_UNIT_NUMBER / Math.LN2;
}

/** How far one share moves the YES price from `p`, in points (1 point = 1 percentage point): `100 · p(1−p)/b`. */
export function pointsPerShare(collateralMicro: bigint | string, p = 0.5): number {
  return (100 * p * (1 - p)) / liquidityUnits(collateralMicro);
}

/** YES after a buy of `units` of YES from price `p` (`priceAfterSpend` in `lib/forecast.ts`, which cannot miss for a buy). */
export function priceAfterBuy(collateralMicro: bigint | string, units: number, p = 0.5): number {
  return priceAfterSpend(p, 'yes', units, liquidityUnits(collateralMicro)) ?? p;
}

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
 * What a chosen collateral means for trading, in words: how far one share moves the odds at 50%, and what a
 * 10-unit buy does from 50%. The create page shows it beside the slider.
 */
export function depthSummary(collateralMicro: bigint | string): { share: string; buy: string } {
  return {
    share: `${pointsText(pointsPerShare(collateralMicro))} points`,
    buy: oddsText(priceAfterBuy(collateralMicro, SAMPLE_BUY_UNITS)),
  };
}

/**
 * The most the market maker can lose for a winner that ends at `p`: `b · ln(2p)`, as a share of the collateral,
 * `ln(2p) / ln 2`. At 75% it is 58.5%, at 90% 84.8%. For the risk line beside the slider.
 */
export function lossShare(winnerAt: number): number {
  return Math.max(0, Math.log(2 * winnerAt) / Math.LN2);
}
