/**
 * The pure parts of the problem page's time charts (#387): where their time axis starts, and the change between
 * the two points of a drag. No React, so they are tested alone (`tests/unit/chart-measure.test.ts`).
 */

const DAY = 86_400_000;

/**
 * Where a problem's time axis starts: the earliest creation of any of its markets, not a window counted back from
 * now or from the first trade. The history chart and the slider under it share it, so they begin at the same
 * moment. `fallback` (now) when there is no market. A date that does not parse is ignored.
 */
export function axisStart(markets: readonly { createdAt: string }[], fallback: number): number {
  let start = Infinity;
  for (const m of markets) {
    const at = Date.parse(m.createdAt);
    if (Number.isFinite(at) && at < start) start = at;
  }
  return Number.isFinite(start) ? start : fallback;
}

/**
 * A YES price's change between two points of the history, in whole percentage points of the two prices as the chart
 * writes them (45% to 40% is −5, whatever the decimals behind). `null` where either point has no price.
 */
export function priceChange(from: number | null, to: number | null): number | null {
  if (from === null || to === null) return null;
  return Math.round(to * 100) - Math.round(from * 100);
}

/** The change in whole days from one date to another (ms), signed; a part of a day rounds to the nearest. */
export function dayChange(from: number, to: number): number {
  return Math.round((to - from) / DAY);
}

/** "+5", "−5", "0": a minus sign, not a hyphen, and no sign on zero (#349). */
export function signed(n: number): string {
  return n === 0 ? '0' : `${n > 0 ? '+' : '−'}${Math.abs(n)}`;
}

/** "+5 pts": the history's change. */
export function pointsText(n: number): string {
  return `${signed(n)} pts`;
}

/** "+12 days", "+1 day", "0 days": the prediction's change. */
export function daysText(n: number): string {
  return `${signed(n)} ${Math.abs(n) === 1 ? 'day' : 'days'}`;
}

/** A drag counts only past this many pixels: a click that wobbles by one is still a click. */
export const DRAG_SLOP = 4;
