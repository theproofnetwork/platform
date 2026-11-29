'use client';

import { useEffect, useState } from 'react';
import { clock, COUNTDOWN_DAYS, dueIn, dueInRefreshMs } from '@/lib/format';
import { ExactTime, exactTime as exact } from './ExactTime';

/**
 * The current time, kept fresh as often as `dueIn(at)` can change: every
 * second in the last hour, every minute within a month, else not at all.
 *
 * The server renders with its own clock and the browser's differs by a
 * moment, so the first client render may disagree; a tick right after
 * hydration corrects it.
 */
function useNow(at: string): number {
  const [now, setNow] = useState(() => Date.now());
  // Re-armed only when the cadence changes (a minute to a second), not on every tick.
  const every = dueInRefreshMs(at, now);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const id = every === null ? undefined : setInterval(tick, every);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [at, every]);
  return now;
}

/**
 * "due in 12:05", "due in 5h 12m", "due in 3 days" or "due 13 Sep 2026", kept
 * current while the page is open. The exact time shows on hover.
 */
export function DueIn({ at, prefix = 'due ' }: { at: string; prefix?: string }) {
  const now = useNow(at);
  return (
    <ExactTime at={at}>
      {prefix}
      {dueIn(at, now)}
    </ExactTime>
  );
}

/**
 * A market page's due date, set apart: the countdown large, the exact time
 * under it, and the last day in red. Further out than the countdown runs, the
 * date is the headline and only the time is repeated under it.
 */
export function DueBanner({ at }: { at: string }) {
  const now = useNow(at);
  const left = new Date(at).getTime() - now;
  const urgent = left < 24 * 60 * 60 * 1000;
  const far = left >= COUNTDOWN_DAYS * 24 * 60 * 60 * 1000;
  return (
    <div className="mx-auto mt-5 w-fit border border-frame bg-card px-5 py-2 text-center">
      <div className="font-sans text-[11px] tracking-wider text-muted uppercase">Proof due</div>
      <time
        dateTime={at}
        className={`block font-mono text-xl tabular-nums ${urgent ? 'text-down' : 'text-ink'}`}
        suppressHydrationWarning
      >
        {dueIn(at, now)}
      </time>
      <div className="font-sans text-xs text-muted" suppressHydrationWarning>
        {far ? `${clock(at)} UTC` : exact(at)}
      </div>
    </div>
  );
}

/** "in 3 days", "in 5h 12m", "in 12:05", kept current; nothing when the due date is further out than that. */
export function Countdown({ at }: { at: string }) {
  const now = useNow(at);
  const left = new Date(at).getTime() - now;
  if (left >= COUNTDOWN_DAYS * 24 * 60 * 60 * 1000) return null;
  return <ExactTime at={at}>{dueIn(at, now)}</ExactTime>;
}
