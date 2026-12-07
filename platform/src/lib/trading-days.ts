/**
 * The daily trading bonus, the trading streak and the activity calendar of a profile (#223). Pure and client-safe: the
 * engine decides with it whether a fill qualifies (`server/trading-days.ts`), and the profile draws with it what the
 * API returns.
 *
 * Days are UTC days, written `YYYY-MM-DD`, everywhere: the day of a fill is the UTC date of its `orders.created_at`.
 */

/** The daily trading bonus, in micro-units: 50 until an admin sets it, 0 is off, at most 1,000. */
export const DAILY_TRADING_BONUS_MICRO = { default: 50_000_000, min: 0, max: 1_000_000_000 } as const;

/**
 * The least cash a fill needs to qualify, in basis points of the bonus: a quarter of it until an admin sets it (12.5 at
 * a bonus of 50), so that a fill of a few micro-units can't collect it; at most the whole bonus.
 */
export const DAILY_TRADING_BONUS_MIN_FILL_BPS = { default: 2500, min: 0, max: 10_000 } as const;

/** The least cash of a qualifying fill, in micro-units, rounded up: `bonus × bps / 10000`. */
export function minQualifyingFillMicro(bonusMicro: bigint, minFillBps: number): bigint {
  const product = bonusMicro * BigInt(minFillBps);
  return (product + 9_999n) / 10_000n;
}

/** Whether a fill of this cash (either sign: a buy's cost or a sale's proceeds) makes the day a trading day. */
export function qualifies(cashMicro: bigint, bonusMicro: bigint, minFillBps: number): boolean {
  const cash = cashMicro < 0n ? -cashMicro : cashMicro;
  return cash > 0n && cash >= minQualifyingFillMicro(bonusMicro, minFillBps);
}

const DAY_MS = 86_400_000;

/** The UTC day of a moment, `YYYY-MM-DD`. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Days since 1970-01-01 of a `YYYY-MM-DD`. */
function dayNumber(day: string): number {
  return Math.round(Date.parse(`${day}T00:00:00.000Z`) / DAY_MS);
}

function dayOf(n: number): string {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

/** The day `n` days after `day` (before, for a negative `n`). */
export function addDays(day: string, n: number): string {
  return dayOf(dayNumber(day) + n);
}

export interface TradingStreak {
  /** The run of days in a row up to today, or up to yesterday while today has no qualifying fill yet; 0 if neither. */
  current: number;
  /** The longest run there has been. */
  longest: number;
  /** The newest trading day; `null` if there is none. */
  lastDay: string | null;
}

/**
 * The current and the longest run of consecutive trading days. A run is still current on a day without a qualifying
 * fill yet, as long as the day before had one: it ends only once a whole day has passed without one.
 */
export function tradingStreak(days: Iterable<string>, today: string): TradingStreak {
  const numbers = [...new Set([...days].map(dayNumber))].sort((a, b) => a - b);
  if (numbers.length === 0) return { current: 0, longest: 0, lastDay: null };
  let longest = 1;
  let run = 1;
  for (let i = 1; i < numbers.length; i += 1) {
    run = numbers[i] === numbers[i - 1] + 1 ? run + 1 : 1;
    if (run > longest) longest = run;
  }
  const last = numbers[numbers.length - 1];
  const now = dayNumber(today);
  // `run` is now the run that ends on the last day; it counts while that day is today or yesterday.
  const current = last === now || last === now - 1 ? run : 0;
  return { current, longest, lastDay: dayOf(last) };
}

/** How many days the calendar shows: a year, ending today. */
export const ACTIVITY_DAYS = 365;

/**
 * The shade of a day by its number of fills: 0 for none, then 1 to 4. Fixed steps rather than a share of the busiest
 * day, so that a square means the same on every profile.
 */
export const FILL_LEVELS = [1, 2, 5, 10] as const;

export function fillLevel(fills: number): 0 | 1 | 2 | 3 | 4 {
  let level = 0;
  for (const least of FILL_LEVELS) if (fills >= least) level += 1;
  return level as 0 | 1 | 2 | 3 | 4;
}

/** What each shade stands for, for the legend: "1", "2–4", "5–9", "10+". */
export function levelLabels(): string[] {
  return FILL_LEVELS.map((least, i) => {
    const next = FILL_LEVELS[i + 1];
    if (next === undefined) return `${least}+`;
    return next - 1 === least ? `${least}` : `${least}–${next - 1}`;
  });
}

export interface ActivityDay {
  date: string;
  fills: number;
}

export interface CalendarCell extends ActivityDay {
  level: 0 | 1 | 2 | 3 | 4;
}

export interface ActivityCalendar {
  /** One column per week, Sunday first; `null` before the first day shown and after today. */
  weeks: (CalendarCell | null)[][];
  /** A month's short name over the column where it starts, as GitHub does. */
  months: { column: number; label: string }[];
  /** Fills in the days shown, and on how many days. */
  totalFills: number;
  activeDays: number;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The grid of the last `days` days up to `today`, weeks as columns and Sunday to Saturday down each, every day shaded by
 * its fills. Days missing from `counts` had none; days outside the range are left out.
 */
export function activityCalendar(counts: ActivityDay[], today: string, days = ACTIVITY_DAYS): ActivityCalendar {
  const byDay = new Map(counts.map((c) => [c.date, c.fills]));
  const end = dayNumber(today);
  const start = end - (days - 1);
  // 1970-01-01 was a Thursday: (n + 4) % 7 is the weekday, 0 for Sunday.
  const first = start - ((start + 4) % 7);
  const weeks: (CalendarCell | null)[][] = [];
  const months: { column: number; label: string }[] = [];
  let totalFills = 0;
  let activeDays = 0;
  let lastMonth = -1;
  for (let sunday = first, column = 0; sunday <= end; sunday += 7, column += 1) {
    const week: (CalendarCell | null)[] = [];
    for (let n = sunday; n < sunday + 7; n += 1) {
      if (n < start || n > end) {
        week.push(null);
        continue;
      }
      const date = dayOf(n);
      const fills = byDay.get(date) ?? 0;
      totalFills += fills;
      if (fills > 0) activeDays += 1;
      week.push({ date, fills, level: fillLevel(fills) });
    }
    const shown = week.find((c) => c !== null)!;
    const month = Number(shown.date.slice(5, 7)) - 1;
    if (month !== lastMonth) {
      months.push({ column, label: MONTHS[month] });
      lastMonth = month;
    }
    weeks.push(week);
  }
  // A month that starts in the last days of the first column would be squeezed against the next one's label.
  if (months.length > 1 && months[1].column - months[0].column < 3) months.shift();
  return { weeks, months, totalFills, activeDays };
}
