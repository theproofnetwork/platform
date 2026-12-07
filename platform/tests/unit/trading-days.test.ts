import { describe, expect, it } from 'vitest';
import {
  activityCalendar,
  addDays,
  fillLevel,
  levelLabels,
  minQualifyingFillMicro,
  qualifies,
  tradingStreak,
  utcDay,
} from '@/lib/trading-days';
import { earnsTradingDays } from '@/server/trading-days';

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
  it('F-223-levels: no fill is 0, then 1, 2–4, 5–9 and 10 or more', () => {
    expect([0, 1, 2, 4, 5, 9, 10, 500].map(fillLevel)).toEqual([0, 1, 2, 2, 3, 3, 4, 4]);
    expect(levelLabels()).toEqual(['1', '2–4', '5–9', '10+']);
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
    expect(calendar).toMatchObject({ totalFills: 0, activeDays: 0 });
  });

  it('F-223-calendar-counts: each day is shaded by its fills; days outside the year are left out', () => {
    const calendar = activityCalendar(
      [
        { date: '2025-01-01', fills: 99 },
        { date: '2026-03-02', fills: 1 },
        { date: '2026-12-06', fills: 3 },
        { date: '2026-12-07', fills: 12 },
      ],
      '2026-12-07',
    );
    const byDate = new Map(
      calendar.weeks
        .flat()
        .filter((c) => c !== null)
        .map((c) => [c.date, c]),
    );
    expect(byDate.get('2026-03-02')).toEqual({ date: '2026-03-02', fills: 1, level: 1 });
    expect(byDate.get('2026-12-06')).toMatchObject({ fills: 3, level: 2 });
    expect(byDate.get('2026-12-07')).toMatchObject({ fills: 12, level: 4 });
    expect(byDate.get('2026-12-05')).toMatchObject({ fills: 0, level: 0 });
    expect(byDate.has('2025-01-01')).toBe(false);
    expect(calendar).toMatchObject({ totalFills: 16, activeDays: 3 });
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
