'use client';

import { useEffect, useRef, useState } from 'react';
import { cn, ScrollArea } from '@/components/ui';
import { day } from '@/lib/format';
import { activityCalendar, levelLabels, type ActivityDay, type TradingStreak } from '@/lib/trading-days';

/** The shade of each level, from no fill to the most: the site's "up" green in steps, so it follows the theme's tokens. */
const SHADES = ['bg-rule-soft', 'bg-up/25', 'bg-up/50', 'bg-up/75', 'bg-up'] as const;

/** A square's side and the gap between squares, in px: 53 weeks are about 640 px, so a phone scrolls the grid alone. */
const CELL = 11;
const GAP = 3;

const plural = (n: number, one: string) => `${n.toLocaleString('en')} ${one}${n === 1 ? '' : 's'}`;

/** "3 fills on 5 Dec 2026", for a square. */
function describe(date: string, fills: number): string {
  return `${fills === 0 ? 'No fills' : plural(fills, 'fill')} on ${day(`${date}T00:00:00.000Z`)}`;
}

/**
 * The activity calendar of a profile (#223): the last year, one square a UTC day, a column a week (Sunday on top), shaded
 * by the number of fills that day (`lib/trading-days.ts` `fillLevel`), as on GitHub. The day and its count show under
 * the grid while the pointer rests on a square, and in each square's `title`. On a narrow screen the grid scrolls
 * sideways inside its box, never the page, and starts scrolled to today.
 */
export function ActivityCalendar({
  days,
  today,
  streak,
}: {
  days: ActivityDay[];
  today: string;
  streak: TradingStreak;
}) {
  const calendar = activityCalendar(days, today);
  const [hover, setHover] = useState<{ date: string; fills: number } | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  // Today is at the right end: show it first, as the scroll box would otherwise open on last year.
  useEffect(() => {
    const box = grid.current?.parentElement;
    if (box) box.scrollLeft = box.scrollWidth;
  }, []);

  const summary = `${plural(calendar.totalFills, 'fill')} in the last year, on ${plural(calendar.activeDays, 'day')}`;
  const labels = levelLabels();
  return (
    <figure className="m-0">
      <ScrollArea axis="x" scrollClassName="pb-2">
        <div
          ref={grid}
          role="img"
          aria-label={summary}
          className="inline-grid font-sans text-[10px] leading-none text-faint"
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
            <span key={name} className="pr-1.5 self-center" style={{ gridColumn: 1, gridRow: 3 + 2 * i }}>
              {name}
            </span>
          ))}
          {calendar.weeks.map((week, w) =>
            week.map((cell, d) =>
              cell === null ? null : (
                <span
                  key={cell.date}
                  title={describe(cell.date, cell.fills)}
                  data-level={cell.level}
                  className={cn('rounded-[2px]', SHADES[cell.level], cell.date === today && 'ring-1 ring-ink/40')}
                  style={{ gridColumn: w + 2, gridRow: d + 2 }}
                  onPointerEnter={() => setHover(cell)}
                />
              ),
            ),
          )}
        </div>
      </ScrollArea>
      <figcaption className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 font-sans text-xs text-muted">
        <span>{hover ? describe(hover.date, hover.fills) : summary}</span>
        <span className="inline-flex items-center gap-1 text-faint" aria-hidden="true">
          Less
          {SHADES.map((shade, level) => (
            <span
              key={shade}
              title={level === 0 ? 'No fills' : `${labels[level - 1]} fills`}
              className={cn('inline-block rounded-[2px]', shade)}
              style={{ width: CELL, height: CELL }}
            />
          ))}
          More
        </span>
      </figcaption>
      {streak.longest > 0 && (
        <p className="mt-2 font-sans text-[13px] text-muted" data-trading-streak>
          Trading streak: {plural(streak.current, 'day')}
          {streak.longest > streak.current && ` · longest ${plural(streak.longest, 'day')}`}
        </p>
      )}
    </figure>
  );
}
