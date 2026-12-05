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
 *    violators), clamped to `[0, 1]`, weighted by each market's weight
 *    (issue #386, #408): a creator may put in more collateral, and a price in
 *    a deeper market has more behind it. How much, is the maker's
 *    (`MakerUi.weight`: for the LMSR its liquidity `b`), and, for a market with
 *    resting orders (issue #219, `weightOf(market, depth)`), the maker's depth plus
 *    theirs: a market with real depth counts for more, one with nothing standing in
 *    it for next to nothing. The price fitted is the market's reference price
 *    (`lib/reference-price.ts`), the maker's own while nothing rests in it. With equal
 *    weights the fit is the unweighted one.
 * 2. Between due dates `F` is linear: the density is constant on each
 *    `(tᵢ₋₁, tᵢ]`, carrying the mass `mᵢ = F̂ᵢ − F̂ᵢ₋₁`.
 * 3. `𝔼 = E[T | T ≤ tₙ] = Σ mᵢ · (tᵢ₋₁ + tᵢ)/2 / F̂ₙ`, defined iff `F̂ₙ > 0`:
 *    the expected solve date among the outcomes the markets cover.
 * 4. `1 − F̂ₙ` is the probability of no proof by the last due date.
 *
 * ## Belief and bets
 *
 * A risk-neutral trader who believes `P(YES) = π` gains `π − x` in expectation on a YES share bought at price `x`,
 * so the best bet in each market moves its price exactly to `π`. So *belief → bets* is "trade each market to your
 * probability", and *bets → belief* is "the prices your bets leave behind". How far a bet moves a price is the
 * market maker's (`lib/price-curve.ts`, `lib/staging.ts`; the LMSR's in `lib/lmsr-curve.ts`). The markets are separate,
 * so a belief need not be monotone to be traded; one that is not is incoherent (`incoherent`).
 */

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

/** A market as the forecast reads it: its due date (ms), YES price and weight (by default 1). */
export interface Point {
  at: number;
  price: number;
  /** What its maker says the price counts (`weightOf`, `lib/maker-ui.ts`), in any one unit: only the ratios between a problem's markets count. */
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

/** A series compares due dates for the same challenge under the same verifier release. */
export function forecastPair(market: { challenge: { id: string }; verifier: { id: string } }): string {
  return `${market.challenge.id}:${market.verifier.id}`;
}

export function forecastGroups<M extends Parameters<typeof forecastPair>[0]>(markets: M[]): M[][] {
  const groups = new Map<string, M[]>();
  for (const market of markets) {
    const key = forecastPair(market);
    const group = groups.get(key);
    if (group) group.push(market);
    else groups.set(key, [market]);
  }
  return [...groups.values()];
}

type ForecastContract = {
  challenge: { title: string; slug: string };
  verifier: { name: string; slug: string };
};

/** Distinguish forecast and trading choices when a problem has more than one contract. */
export function forecastLabel(market: ForecastContract, alternatives: ForecastContract[]): string {
  const { challenge, verifier } = market;
  const matching = alternatives.filter(
    (m) => m.challenge.title === challenge.title && m.verifier.name === verifier.name,
  );
  const title = matching.some((m) => m.challenge.slug !== challenge.slug)
    ? `${challenge.title} (${challenge.slug})`
    : challenge.title;
  const release = matching.some((m) => m.verifier.slug !== verifier.slug)
    ? `${verifier.name} (${verifier.slug})`
    : verifier.name;
  return `${title} · ${release}`;
}
