/**
 * The LMSR's price curve in closed form, for the pages (issue #77, #386, #408). Pure maths, client-safe, `number` only:
 * for display and for sizing orders, never for money that is stored (that is `lib/money.ts` and the engine, which
 * prices every order through `server/makers/lmsr.ts`). Only the LMSR's descriptor (`lib/lmsr-ui.ts`) imports this; a
 * page asks the market's `makerUi(type)` for a `PriceCurve` and so never knows it is this one.
 *
 * ## Belief and bets
 *
 * A binary LMSR market with liquidity `b` and YES price `p`. Write
 * `logit x = ln(x/(1−x))`. Buying `Δ` YES shares costs
 * `b·ln(1 − p + p·e^{Δ/b})` (`lib/lmsr.ts`) and moves the price to
 * `q = σ(logit p + Δ/b)`. Solving for a target price `q`:
 *
 * - `q > p`: buy `Δ = b·(logit q − logit p)` YES for `b·ln((1−p)/(1−q))`.
 * - `q < p`: buy `Δ = b·(logit p − logit q)` NO for `b·ln(p/q)`.
 *
 * and the other way round, spending `c` moves YES to `1 − (1−p)·e^{−c/b}`
 * (on YES) or `p·e^{−c/b}` (on NO).
 *
 * A risk-neutral trader who believes `P(YES) = π` gains `π − x` in
 * expectation on a YES share bought at price `x`, so the best bet in each
 * market moves its price exactly to `π`, and is expected to gain
 * `b·KL(π ‖ p) ≥ 0` (Bernoulli relative entropy). So *belief → bets* is
 * "trade each market to your probability", and *bets → belief* is "the
 * prices your bets leave behind".
 *
 * ## Depth
 *
 * The market maker's collateral `K` is the most it can lose, `b · ln 2`, so `b = K / ln 2`: a larger collateral
 * is a deeper market, and one share or one unit spent moves the odds less (`p(1−p)/b` per share at price `p`).
 */
import { MICRO_PER_UNIT_NUMBER } from './money';
import { clampPrice, type Bet, type DepthModel, type PriceCurve } from './price-curve';

/** `ln(x / (1 − x))`. */
export function logit(x: number): number {
  return Math.log(x / (1 - x));
}

/** `1 / (1 + e^{−y})`. */
export function sigmoid(y: number): number {
  return 1 / (1 + Math.exp(-y));
}

/** The bet that moves YES from `p` to `q` in a market with liquidity `b`; `null` when `q = p`. */
export function betToPrice(p: number, q: number, b: number): Bet | null {
  const target = clampPrice(q);
  if (Math.abs(target - p) < 1e-9) return null;
  if (target > p)
    return { side: 'yes', shares: b * (logit(target) - logit(p)), cost: b * Math.log((1 - p) / (1 - target)) };
  return { side: 'no', shares: b * (logit(p) - logit(target)), cost: b * Math.log(p / target) };
}

/**
 * The YES price after spending `cost` (≥ 0) on `side`, from YES price `p`; a
 * negative `cost` is a sale's proceeds of `side` shares, valid only while the
 * result stays in (0, 1) (`null` past it: more than the market can pay back).
 */
export function priceAfterSpend(p: number, side: 'yes' | 'no', cost: number, b: number): number | null {
  const k = Math.exp(-cost / b);
  const q = side === 'yes' ? 1 - (1 - p) * k : p * k;
  return q > 0 && q < 1 ? q : null;
}

/** Shares of `side` that move YES from `p` to `q` (negative: shares sold). */
export function sharesBetween(p: number, q: number, side: 'yes' | 'no', b: number): number {
  const d = b * (logit(q) - logit(p));
  return side === 'yes' ? d : -d;
}

/**
 * The expected gain of the best bet for a belief `pi` against price `p`:
 * `b · KL(Bern(π) ‖ Bern(p))`.
 */
export function expectedGain(pi: number, p: number, b: number): number {
  const t = (x: number, y: number) => (x === 0 ? 0 : x * Math.log(x / y));
  return b * (t(pi, p) + t(1 - pi, 1 - p));
}

/** The curve of an LMSR market with liquidity `b` (the market's own `b`, in micro-units). */
export function lmsrCurve(b: number): PriceCurve {
  return {
    betToPrice: (p, q) => betToPrice(p, q, b),
    priceAfterSpend: (p, side, cost) => priceAfterSpend(p, side, cost, b),
    priceAfterShares: (p, yesShares) => sigmoid(logit(p) + yesShares / b),
    sharesBetween: (p, q, side) => sharesBetween(p, q, side, b),
  };
}

/** `b` in units (not micro-units) for a collateral in micro-units: `K / ln 2`. */
export function liquidityUnits(collateralMicro: bigint | string): number {
  return Number(BigInt(collateralMicro)) / MICRO_PER_UNIT_NUMBER / Math.LN2;
}

/** How far one share moves the YES price from `p`, in points (1 point = 1 percentage point): `100 · p(1−p)/b`. */
export function pointsPerShare(collateralMicro: bigint | string, p = 0.5): number {
  return (100 * p * (1 - p)) / liquidityUnits(collateralMicro);
}

/** YES after a buy of `units` of YES from price `p` (`priceAfterSpend`, which cannot miss for a buy). */
export function priceAfterBuy(collateralMicro: bigint | string, units: number, p = 0.5): number {
  return priceAfterSpend(p, 'yes', units, liquidityUnits(collateralMicro)) ?? p;
}

/**
 * The most the market maker can lose for a winner that ends at `p`: `b · ln(2p)`, as a share of the collateral,
 * `ln(2p) / ln 2`. At 75% it is 58.5%, at 90% 84.8%. For the risk line beside the slider.
 */
export function lossShare(winnerAt: number): number {
  return Math.max(0, Math.log(2 * winnerAt) / Math.LN2);
}

/** What the LMSR's collateral means for trading: the pages' Depth block and the create page's slider. */
export const LMSR_DEPTH: DepthModel = {
  about: (sizeMicro) =>
    `The market maker’s collateral: the most it can lose, b · ln 2, with b = ${Math.round(sizeMicro / 1_000_000)}. A larger one is a deeper market, and the odds move less per trade.`,
  pointsPerShare,
  priceAfterBuy,
  lossShare,
};
