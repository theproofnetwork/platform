/**
 * What a problem's markets say together about *when* it gets solved, and how
 * a belief about that turns into bets (issue #77). Pure maths, client-safe,
 * `number` only: everything here is for display and for sizing orders, never
 * for money that is stored (that is `lib/money.ts` and the engine).
 *
 * ## Model
 *
 * Let `T` be the time a proof of the problem is accepted (`∞` if never). A
 * binary market `i` due at `tᵢ` pays YES iff `T ≤ tᵢ`, so its YES price `pᵢ`
 * is the market's estimate of the distribution function `F(tᵢ) = P(T ≤ tᵢ)`.
 * With `t₁ ≤ … ≤ tₙ` the open markets' due dates and `t₀` now (`F(t₀) = 0`:
 * an open market means no proof yet):
 *
 * 1. `F` must be non-decreasing, but the markets are traded separately, so
 *    their prices need not be. The fit `F̂` is the least-squares
 *    non-decreasing fit to `p` (isotonic regression, pool adjacent
 *    violators), clamped to `[0, 1]`, weighted by each market's liquidity `b`
 *    (issue #386): a creator may put in more collateral, and a price in a
 *    deeper market has more behind it. With equal `b` the weights are equal.
 * 2. Between due dates `F` is linear: the density is constant on each
 *    `(tᵢ₋₁, tᵢ]`, carrying the mass `mᵢ = F̂ᵢ − F̂ᵢ₋₁`.
 * 3. `𝔼 = E[T | T ≤ tₙ] = Σ mᵢ · (tᵢ₋₁ + tᵢ)/2 / F̂ₙ`, defined iff `F̂ₙ > 0`:
 *    the expected solve date among the outcomes the markets cover.
 * 4. `1 − F̂ₙ` is the probability of no proof by the last due date.
 *
 * ## Belief and bets (LMSR)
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
 * prices your bets leave behind". The markets are separate, so a belief need
 * not be monotone to be traded; one that is not is incoherent (`incoherent`).
 */

/** `ln(x / (1 − x))`. */
export function logit(x: number): number {
  return Math.log(x / (1 - x));
}

/** `1 / (1 + e^{−y})`. */
export function sigmoid(y: number): number {
  return 1 / (1 + Math.exp(-y));
}

/**
 * The least-squares non-decreasing fit to `ys` with weights `ws` (default 1):
 * pool adjacent violators. `O(n)` amortised.
 */
export function isotonic(ys: number[], ws: number[] = ys.map(() => 1)): number[] {
  const blocks: { sum: number; weight: number; count: number }[] = [];
  ys.forEach((y, i) => {
    blocks.push({ sum: y * ws[i], weight: ws[i], count: 1 });
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1];
      const a = blocks[blocks.length - 2];
      if (a.sum / a.weight <= b.sum / b.weight) break;
      blocks.splice(-2, 2, { sum: a.sum + b.sum, weight: a.weight + b.weight, count: a.count + b.count });
    }
  });
  return blocks.flatMap((b) => Array<number>(b.count).fill(b.sum / b.weight));
}

/** A market as the forecast reads it: its due date (ms), YES price and liquidity `b` (the weight, by default 1). */
export interface Point {
  at: number;
  price: number;
  /** The market's `b`, in any one unit: only the ratios between a problem's markets count. */
  weight?: number;
}

export interface Forecast {
  /** Now, where `F = 0` (ms). */
  from: number;
  /** The due dates in order with the fitted `F̂` at each (ms, probability). */
  curve: Point[];
  /** `E[T | T ≤ tₙ]` (ms), or `null` when the markets give it no mass. */
  expected: number | null;
  /** `P(T ≤ tₙ)` under the fit. */
  solvedByLast: number;
  /** Whether the prices themselves are non-decreasing in the due date. */
  monotone: boolean;
}

/**
 * The forecast of the open markets `points` (any order) seen at `now` (ms).
 * Due dates at or before `now` are left out. `null` without any.
 */
export function forecast(points: Point[], now: number): Forecast | null {
  const sorted = points.filter((p) => p.at > now).sort((a, b) => a.at - b.at || a.price - b.price);
  if (sorted.length === 0) return null;
  const raw = sorted.map((p) => p.price);
  const weights = sorted.map((p) =>
    p.weight !== undefined && p.weight > 0 && Number.isFinite(p.weight) ? p.weight : 1,
  );
  const fit = isotonic(raw, weights).map((v) => Math.min(1, Math.max(0, v)));
  let mean = 0;
  let prevAt = now;
  let prevF = 0;
  sorted.forEach((p, i) => {
    mean += (fit[i] - prevF) * ((prevAt + p.at) / 2);
    prevAt = p.at;
    prevF = fit[i];
  });
  const last = fit[fit.length - 1];
  return {
    from: now,
    curve: sorted.map((p, i) => ({ at: p.at, price: fit[i] })),
    expected: last > 0 ? mean / last : null,
    solvedByLast: last,
    monotone: raw.every((v, i) => i === 0 || raw[i - 1] <= v),
  };
}

/** `𝔼` now minus `𝔼` then, in whole days (rounded), or `null` when either is undefined. */
export function expectedShiftDays(now: Forecast | null, then: Forecast | null): number | null {
  if (now?.expected == null || then?.expected == null) return null;
  return Math.round((now.expected - then.expected) / 86_400_000);
}

/** A bet in one binary market: buy `shares` of `side` for `cost` (both in the units of `b`). */
export interface Bet {
  side: 'yes' | 'no';
  shares: number;
  cost: number;
}

/** Prices this close to 0 or 1 are not reachable targets (the cost diverges). */
export const PRICE_EPS = 1e-4;

function clampPrice(q: number): number {
  return Math.min(1 - PRICE_EPS, Math.max(PRICE_EPS, q));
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

/** Whether a belief (in due-date order) says solved-by-later is less likely than solved-by-earlier anywhere. */
export function incoherent(beliefs: number[]): boolean {
  return beliefs.some((v, i) => i > 0 && v < beliefs[i - 1] - 1e-9);
}

/**
 * The price chart's line for a market, linear between points, as SVG path
 * coordinates are drawn: a helper for the prediction plot, which draws `F̂`
 * from `(from, 0)` through each due date.
 */
export function curveWithOrigin(f: Forecast): Point[] {
  return [{ at: f.from, price: 0 }, ...f.curve];
}
