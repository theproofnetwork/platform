'use client';

import { useEffect, useRef, useState } from 'react';
import { cn } from '@/components/ui';
import { compactMoney, day } from '@/lib/format';
import { activityCalendar, type TradingStreak } from '@/lib/trading-days';

/** The shade of each level, from no trade to the most: the site's "up" green in steps, so it follows the theme's tokens. */
const SHADES = ['bg-rule-soft', 'bg-up/25', 'bg-up/50', 'bg-up/75', 'bg-up'] as const;

/** A square's side and the gap between squares, in px: 53 weeks are about 770 px, so a phone scrolls the grid alone. */
const CELL = 11;
const GAP = 3;

const plural = (n: number, one: string) => `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`;

/** "1.2k $𝕚 traded · 4 Dec 2026" for a day with trades, the date alone for one without. */
export function describeDay(date: string, volumeMicro: bigint): string {
  const when = day(`${date}T00:00:00.000Z`);
  return volumeMicro > 0n ? `${compactMoney(volumeMicro)} traded · ${when}` : when;
}

/**
 * The activity calendar of a profile (#223): the last year, one square a UTC day, a column a week (Sunday on top), shaded
 * by what the trader traded that day against their own other days (`lib/trading-days.ts` `volumeLeveler`), as on
 * GitHub. Never a count of trades (#78): the volume, to two significant figures, as the ranking shows it. The day shows
 * under the grid while the pointer rests on a square, and in each square's `title`.
 *
 * The grid is centred while it fits; on a narrow screen it scrolls sideways inside its own box, never the page, and
 * opens on today. The box is as wide as the grid and at most the section (`w-fit max-w-full`), centred with `mx-auto`:
 * centring an overflowing box with `justify-center` would cut off its left end, where the scroll can't reach.
 */
export function ActivityCalendar({
  days,
  today,
  streak,
}: {
  /** `GET /accounts/{handle}/activity`'s days: the volume in micro-units, as a decimal string. */
  days: { date: string; volumeMicro: string }[];
  today: string;
  streak: TradingStreak;
}) {
  const calendar = activityCalendar(
    days.map((d) => ({ date: d.date, volumeMicro: BigInt(d.volumeMicro) })),
    today,
  );
  const [hover, setHover] = useState<{ date: string; volumeMicro: bigint } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // Today is at the right end: show it first, as the scroll box would otherwise open on last year.
  useEffect(() => {
    if (box.current) box.current.scrollLeft = box.current.scrollWidth;
  }, []);

  const summary =
    calendar.activeDays === 0
      ? 'No trades in the last year'
      : `Traded on ${plural(calendar.activeDays, 'day')} in the last year`;
  return (
    <figure className="m-0 flex flex-col items-center">
      <div ref={box} className="mx-auto w-fit max-w-full overflow-x-auto pb-2" data-activity-scroll>
        <div
          role="img"
          aria-label={summary}
          // The right padding holds a month name that starts in the last column, so the grid fits its box without a scroll.
          className="inline-grid pr-3 font-sans text-[10px] leading-none text-faint"
          style={{
            gridTemplateColumns: `auto repeat(${calendar.weeks.length}, ${CELL}px)`,
            gridTemplateRows: `auto repeat(7, ${CELL}px)`,
            gap: GAP,
          }}
          onPointerLeave={() => setHover(null)}
        >
          {calendar.months.map((m) => (
            <span
              key={`${m.column}-${m.label}`}
              className="pb-1 whitespace-nowrap"
              style={{ gridColumn: m.column + 2, gridRow: 1 }}
            >
              {m.label}
            </span>
          ))}
          {(['Mon', 'Wed', 'Fri'] as const).map((name, i) => (
            <span key={name} className="self-center pr-1.5" style={{ gridColumn: 1, gridRow: 3 + 2 * i }}>
              {name}
            </span>
          ))}
          {calendar.weeks.map((week, w) =>
            week.map((cell, d) =>
              cell === null ? null : (
                <span
                  key={cell.date}
                  title={describeDay(cell.date, cell.volumeMicro)}
                  data-level={cell.level}
                  className={cn('rounded-[2px]', SHADES[cell.level], cell.date === today && 'ring-1 ring-ink/40')}
                  style={{ gridColumn: w + 2, gridRow: d + 2 }}
                  onPointerEnter={() => setHover(cell)}
                />
              ),
            ),
          )}
        </div>
      </div>
      <figcaption className="mt-1 flex w-full max-w-[770px] flex-wrap items-center justify-between gap-x-4 gap-y-1 font-sans text-xs text-muted">
        <span>{hover ? describeDay(hover.date, hover.volumeMicro) : summary}</span>
        <span className="inline-flex items-center gap-1 text-faint" aria-hidden="true">
          Less
          {SHADES.map((shade) => (
            <span
              key={shade}
              className={cn('inline-block rounded-[2px]', shade)}
              style={{ width: CELL, height: CELL }}
            />
          ))}
          More
        </span>
      </figcaption>
      {streak.longest > 0 && (
        <p className="mt-2 text-center font-sans text-[13px] text-muted" data-trading-streak>
          Trading streak: {plural(streak.current, 'day')}
          {streak.longest > streak.current && ` · longest ${plural(streak.longest, 'day')}`}
        </p>
      )}
    </figure>
  );
}
