'use client';

import { useRef } from 'react';
import { cn } from './cn';

const marker = 'cursor-pointer list-none [&::-webkit-details-marker]:hidden';
const heading = `font-serif text-lg leading-snug font-normal [font-variant-caps:small-caps] text-ink ${marker}`;
/** The quiet text button that folds a section with `dismiss`, and, folded, the heading that unfolds it. */
const textButton = 'font-sans text-[13px] text-muted underline-offset-4 hover:text-ink hover:underline';

/** Stores whether a section was left open, for a year, in the cookie the next page load reads. */
export function rememberOpen(cookie: string, open: boolean) {
  document.cookie = `${cookie}=${open ? '1' : '0'}; path=/; max-age=31536000; samesite=lax`;
}

/**
 * A section that folds away under its heading, and remembers whether it was
 * left open in a cookie the server reads (`cookies().get(cookie)`), so the
 * page renders it that way with no flash. A preference only: no account, no
 * API. From acceptodds.
 *
 * With `dismiss`, the heading shows only while folded, as a small centred
 * text link: open, the section folds away by a quiet text button below its
 * content, reading `dismiss`.
 */
export function Collapsible({
  cookie,
  open,
  summary,
  className,
  summaryClassName,
  id,
  dismiss,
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
  /** The text of the button below the content that folds it; the heading is hidden while open. */
  dismiss?: string;
  children: React.ReactNode;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const running = useRef<Animation | null>(null);

  /** Folds or unfolds it, its height sliding and its content fading (none where the viewer asks for less motion). */
  function toggle(next: boolean) {
    const d = details.current;
    const b = body.current;
    if (!d || !b) return;
    running.current?.cancel();
    if (typeof b.animate !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      d.open = next;
      return;
    }
    // Opened first, so the content has a height to grow to; closed only once it has slid away.
    if (next) d.open = true;
    const height = `${b.scrollHeight}px`;
    const shown = { height, opacity: 1 };
    const hidden = { height: '0px', opacity: 0 };
    b.style.overflow = 'hidden';
    const animation = b.animate(next ? [hidden, shown] : [shown, hidden], { duration: 250, easing: 'ease-in-out' });
    running.current = animation;
    animation.onfinish = () => {
      b.style.overflow = '';
      running.current = null;
      if (!next) d.open = false;
    };
    animation.oncancel = () => {
      b.style.overflow = '';
    };
  }

  return (
    <details
      ref={details}
      id={id}
      open={open}
      className={cn('group', className)}
      onToggle={(e) => rememberOpen(cookie, (e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary
        className={cn(
          dismiss ? cn('mx-auto block w-fit group-open:hidden', marker, textButton) : cn('mt-7 mb-2', heading),
          summaryClassName,
        )}
        onClick={(e) => {
          // The browser's own toggle is instant: animated here instead (Enter and Space click it too).
          e.preventDefault();
          toggle(!e.currentTarget.parentElement?.hasAttribute('open'));
        }}
      >
        {summary}{' '}
        <span className="inline-block transition-transform group-open:rotate-90" aria-hidden>
          ›
        </span>
      </summary>
      <div ref={body}>
        {children}
        {dismiss && (
          <div className="mt-2 text-center">
            <button
              type="button"
              data-dismiss
              className={cn('cursor-pointer', textButton)}
              onClick={() => toggle(false)}
            >
              {dismiss}
            </button>
          </div>
        )}
      </div>
    </details>
  );
}
