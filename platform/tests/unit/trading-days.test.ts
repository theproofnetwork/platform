import { describe, expect, it } from 'vitest';
import {
  activityCalendar,
  addDays,
  volumeLeveler,
  volumeQuartiles,
  minQualifyingFillMicro,
  qualifies,
  tradingStreak,
  utcDay,
} from '@/lib/trading-days';
import { earnsTradingDays } from '@/server/trading-days';
import { bonusAmount, bonusPaidLine, bonusStatusLine, type DailyBonusStatusJson } from '@/lib/daily-bonus';
import { describeDay } from '@/app/u/[handle]/ActivityCalendar';

/** Issue #223: the rules behind the daily trading bonus, the streak and the activity calendar, without a database. */

const M = 1_000_000n;

describe('the minimum fill (issue #223)', () => {
  it('F-223-min-fill: a quarter of 50 is 12.5; the cash of a sale counts as that of a buy; 0 qualifies nothing', () => {
    expect(minQualifyingFillMicro(50n * M, 2500)).toBe(12_500_000n);
    // Rounded up: a third of 1 micro-unit is 1.
    expect(minQualifyingFillMicro(1n, 3333)).toBe(1n);
    expect(qualifies(12_500_000n, 50n * M, 2500)).toBe(true);
    expect(qualifies(12_499_999n, 50n * M, 2500)).toBe(false);
    expect(qualifies(-12_500_000n, 50n * M, 2500)).toBe(true);
    expect(qualifies(0n, 50n * M, 0)).toBe(false);
    expect(qualifies(1n, 50n * M, 0)).toBe(true);
    // A bonus of 0 has a minimum of 0: any fill that moved cash is a trading day.
    expect(qualifies(1n, 0n, 2500)).toBe(true);
  });

  it('F-223-who-earns: never a house account, the platform’s, an admin’s or a deleted one', () => {
    const plain = { isHouse: false, isPlatform: false, isAdmin: false, deletedAt: null };
    expect(earnsTradingDays(plain)).toBe(true);
    expect(earnsTradingDays({ ...plain, isHouse: true })).toBe(false);
    expect(earnsTradingDays({ ...plain, isPlatform: true })).toBe(false);
    expect(earnsTradingDays({ ...plain, isAdmin: true })).toBe(false);
    expect(earnsTradingDays({ ...plain, deletedAt: new Date() })).toBe(false);
  });
});

describe('the trading streak (issue #223)', () => {
  const today = '2026-12-07';

  it('F-223-streak-empty: no days, no streak', () => {
    expect(tradingStreak([], today)).toEqual({ current: 0, longest: 0, lastDay: null });
  });

  it('F-223-streak-today: a run up to today is current', () => {
    expect(tradingStreak(['2026-12-05', '2026-12-06', '2026-12-07'], today)).toEqual({
      current: 3,
      longest: 3,
      lastDay: '2026-12-07',
    });
  });

  it('F-223-streak-yesterday: a run up to yesterday still counts while today has no fill yet', () => {
    expect(tradingStreak(['2026-12-05', '2026-12-06'], today)).toMatchObject({ current: 2, longest: 2 });
  });

  it('F-223-streak-broken: a whole day without a fill ends it; the longest stays', () => {
    expect(tradingStreak(['2026-11-01', '2026-11-02', '2026-11-03', '2026-12-05'], today)).toEqual({
      current: 0,
      longest: 3,
      lastDay: '2026-12-05',
    });
    expect(tradingStreak(['2026-11-01', '2026-11-02', '2026-11-03', '2026-12-06', '2026-12-07'], today)).toMatchObject({
      current: 2,
      longest: 3,
    });
  });

  it('F-223-streak-order: days in any order, twice, and across a month and a year end', () => {
    expect(tradingStreak(['2027-01-01', '2026-12-31', '2026-12-30', '2026-12-31'], '2027-01-01')).toEqual({
      current: 3,
      longest: 3,
      lastDay: '2027-01-01',
    });
    // Across February of a leap year.
    expect(tradingStreak(['2028-02-28', '2028-02-29', '2028-03-01'], '2028-03-02')).toMatchObject({ current: 3 });
  });

  it('F-223-utc-day: the day of a moment is its UTC date', () => {
    expect(utcDay(new Date('2026-12-07T23:59:59.999Z'))).toBe('2026-12-07');
    expect(utcDay(new Date('2026-12-08T00:30:00+01:00'))).toBe('2026-12-07');
    expect(addDays('2026-12-07', -364)).toBe('2025-12-08');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('the activity calendar (issue #223)', () => {
  const M = 1_000_000n;

  it('F-223-quartiles: the 25th, 50th and 75th percentiles of the days with trades, by nearest rank', () => {
    expect(volumeQuartiles([])).toBeNull();
    expect(volumeQuartiles([0n, 0n])).toBeNull();
    expect(volumeQuartiles([4n, 1n, 3n, 2n])).toEqual([1n, 2n, 3n]);
    expect(volumeQuartiles([10n, 20n, 30n, 40n, 50n, 60n, 70n, 80n])).toEqual([20n, 40n, 60n]);
  });

  it('F-223-levels: no trades is 0; then by the trader’s own quartiles, the busiest days darkest', () => {
    const level = volumeLeveler([10n, 20n, 30n, 40n, 50n, 60n, 70n, 80n].map((v) => v * M));
    expect([0n, 10n, 20n, 30n, 40n, 50n, 60n, 70n, 80n, 500n].map((v) => level(v * M))).toEqual([
      0, 1, 1, 2, 2, 3, 3, 4, 4, 4,
    ]);
  });

  it('F-223-levels-few: with one to three days the busiest is darkest and each smaller one a shade lighter', () => {
    expect(volumeLeveler([5n])(5n)).toBe(4);
    const two = volumeLeveler([5n, 9n]);
    expect([two(5n), two(9n), two(0n)]).toEqual([3, 4, 0]);
    const three = volumeLeveler([5n, 9n, 7n]);
    expect([three(5n), three(7n), three(9n)]).toEqual([2, 3, 4]);
    // The same volume twice is the same shade.
    const ties = volumeLeveler([5n, 5n, 9n]);
    expect([ties(5n), ties(9n)]).toEqual([3, 4]);
  });

  it('F-223-calendar-shape: 365 days up to today, weeks as columns from Sunday, nothing after today', () => {
    // 2026-12-07 is a Monday.
    const calendar = activityCalendar([], '2026-12-07');
    const cells = calendar.weeks.flat().filter((c) => c !== null);
    expect(cells).toHaveLength(365);
    expect(cells[0].date).toBe('2025-12-08');
    expect(cells.at(-1)!.date).toBe('2026-12-07');
    for (const week of calendar.weeks) expect(week).toHaveLength(7);
    // The first column starts on the Sunday before 2025-12-08 (a Monday): its Sunday is empty.
    expect(calendar.weeks[0][0]).toBeNull();
    expect(calendar.weeks[0][1]!.date).toBe('2025-12-08');
    // The last column holds Sunday and Monday, then nothing.
    const last = calendar.weeks.at(-1)!;
    expect(last.map((c) => c?.date ?? null)).toEqual(['2026-12-06', '2026-12-07', null, null, null, null, null]);
    expect(calendar.weeks).toHaveLength(53);
    expect(calendar.activeDays).toBe(0);
  });

  it('F-223-calendar-volume: each day shaded by its volume against the year’s other days; days outside it left out', () => {
    const calendar = activityCalendar(
      [
        // Outside the year: neither shown nor counted for the quartiles.
        { date: '2025-01-01', volumeMicro: 9_000n * M },
        { date: '2026-03-02', volumeMicro: 12n * M },
        { date: '2026-12-06', volumeMicro: 30n * M },
        { date: '2026-12-07', volumeMicro: 1_200n * M },
      ],
      '2026-12-07',
    );
    const byDate = new Map(
      calendar.weeks
        .flat()
        .filter((c) => c !== null)
        .map((c) => [c.date, c]),
    );
    expect(byDate.get('2026-03-02')).toEqual({ date: '2026-03-02', volumeMicro: 12n * M, level: 2 });
    expect(byDate.get('2026-12-06')).toMatchObject({ level: 3 });
    expect(byDate.get('2026-12-07')).toMatchObject({ volumeMicro: 1_200n * M, level: 4 });
    expect(byDate.get('2026-12-05')).toMatchObject({ volumeMicro: 0n, level: 0 });
    expect(byDate.has('2025-01-01')).toBe(false);
    expect(calendar.activeDays).toBe(3);
  });

  it('F-223-calendar-months: a label over the column where each month starts, none crowded', () => {
    const { months } = activityCalendar([], '2026-12-07');
    // Last December's first weeks, then every month to this one.
    expect(months.map((m) => m.label)).toEqual([
      'Dec',
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ]);
    const columns = months.map((m) => m.column);
    for (let i = 1; i < columns.length; i += 1) expect(columns[i] - columns[i - 1]).toBeGreaterThanOrEqual(4);
  });
});

describe('the daily trading bonus lines (issue #223)', () => {
  const status = (over: Partial<DailyBonusStatusJson> = {}): DailyBonusStatusJson => ({
    amountMicro: '50000000',
    minFillMicro: '12500000',
    earnedToday: false,
    streak: { current: 0, longest: 0 },
    ...over,
  });

  it('F-223-line-amounts: amounts exact to the cent and no longer', () => {
    expect([bonusAmount('50000000'), bonusAmount('12500000'), bonusAmount(10_000n), bonusAmount('12340000')]).toEqual(
      ['50 $𝕚', '12.5 $𝕚', '0.01 $𝕚', '12.34 $𝕚'].map((t) => t.replace(' ', ' ')),
    );
  });

  it('F-223-line-before: what to trade for today’s bonus, from the settings’ amounts', () => {
    expect(bonusStatusLine(status())).toBe('Trade 12.5 $𝕚 or more today for your 50 $𝕚 daily bonus');
    expect(bonusStatusLine(status({ amountMicro: '100000000', minFillMicro: '1000000' }))).toBe(
      'Trade 1 $𝕚 or more today for your 100 $𝕚 daily bonus',
    );
  });

  it('F-223-line-after: earned, with the streak', () => {
    expect(bonusStatusLine(status({ earnedToday: true, streak: { current: 4, longest: 9 } }))).toBe(
      'Today’s bonus earned ✓ · 4-day streak',
    );
  });

  it('F-223-line-hidden: no status (off, signed out, or an account that can’t get it) is no line', () => {
    expect(bonusStatusLine(null)).toBeNull();
    expect(bonusStatusLine(undefined)).toBeNull();
  });

  it('F-223-line-paid: the confirmation of an order that earned it', () => {
    expect(bonusPaidLine({ paidMicro: '50000000', streak: 4 })).toBe('+50 $𝕚 daily trading bonus · 4-day streak');
    expect(bonusPaidLine({ paidMicro: '50000000', streak: 1 })).toBe('+50 $𝕚 daily trading bonus · 1-day streak');
    expect(bonusPaidLine(null)).toBeNull();
  });

  it('F-223-day-hover: a day with trades says what was traded, compactly; an empty day only its date', () => {
    expect(describeDay('2026-12-04', 1_200n * M)).toBe('1.2k $𝕚 traded · 4 Dec 2026');
    expect(describeDay('2026-12-04', 0n)).toBe('4 Dec 2026');
  });
});
