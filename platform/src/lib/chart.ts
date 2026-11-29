const DAY_MS = 86_400_000;
const two = (n: number) => String(n).padStart(2, '0');
/** "08.11": a day, UTC. */
const dayDot = (d: Date) => `${two(d.getUTCDate())}.${two(d.getUTCMonth() + 1)}`;
/** "14:00": a time of day, UTC. */
const hourDot = (d: Date) => `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;

/**
 * The labels of a time axis's date markers (`ts` ascending, ms), as #78 asks: days ("08.11") while the markers
 * are a day or more apart; closer, the hour ("14:00"), with the date only on the first marker of each day
 * ("09.11 06:00", or "09.11" at midnight), so markers of one day don't repeat it.
 */
export function markLabels(ts: number[]): string[] {
  const days = ts.map((t) => Math.floor(t / DAY_MS));
  const hourly = ts.some((t, i) => i > 0 && (t - ts[i - 1] < DAY_MS || days[i] === days[i - 1]));
  return ts.map((t, i) => {
    const d = new Date(t);
    if (!hourly) return dayDot(d);
    if (i > 0 && days[i] === days[i - 1]) return hourDot(d);
    return t % DAY_MS === 0 ? dayDot(d) : `${dayDot(d)} ${hourDot(d)}`;
  });
}

/**
 * The index of the point in force at `ms` on a step chart: the last one at or
 * before it, since a price holds until the next fill changes it. Before the
 * first point, the first. `times` ascending, in ms.
 */
export function stepIndexAt(times: number[], ms: number): number {
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid] <= ms) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
