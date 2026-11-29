'use client';

import { clock, day } from '@/lib/format';
import { Tip } from './ui';

/** "13 Sep 2026, 09:05 UTC". */
export function exactTime(at: string): string {
  return `${day(at)}, ${clock(at)} UTC`;
}

/**
 * A `<time>` whose exact date and time show at once on hover or focus (#78), for a relative or shortened one
 * ("3 days ago", "due in 5h 12m").
 */
export function ExactTime({
  at,
  className,
  focusable = true,
  children,
}: {
  at: string;
  className?: string;
  /** False inside a link or a button, which the keyboard reaches already. */
  focusable?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tip content={exactTime(at)}>
      <time dateTime={at} tabIndex={focusable ? 0 : undefined} className={className} suppressHydrationWarning>
        {children}
      </time>
    </Tip>
  );
}
