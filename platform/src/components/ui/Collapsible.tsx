'use client';

import { cn } from './cn';

const heading =
  'font-serif text-lg leading-snug font-normal [font-variant-caps:small-caps] text-ink cursor-pointer list-none [&::-webkit-details-marker]:hidden';

/**
 * A section that folds away under its heading, and remembers whether it was
 * left open in a cookie the server reads (`cookies().get(cookie)`), so the
 * page renders it that way with no flash. A preference only: no account, no
 * API. From acceptodds.
 */
export function Collapsible({
  cookie,
  open,
  summary,
  className,
  summaryClassName,
  id,
  children,
}: {
  cookie: string;
  open: boolean;
  /** The heading's content. */
  summary: React.ReactNode;
  className?: string;
  /** Merged into the heading's classes, e.g. to change its margins. */
  summaryClassName?: string;
  id?: string;
  children: React.ReactNode;
}) {
  return (
    <details
      id={id}
      open={open}
      className={cn('group', className)}
      onToggle={(e) => {
        const v = (e.currentTarget as HTMLDetailsElement).open ? '1' : '0';
        document.cookie = `${cookie}=${v}; path=/; max-age=31536000; samesite=lax`;
      }}
    >
      <summary className={cn('mt-7 mb-2', heading, summaryClassName)}>
        {summary}{' '}
        <span className="inline-block group-open:rotate-90" aria-hidden>
          ›
        </span>
      </summary>
      {children}
    </details>
  );
}
