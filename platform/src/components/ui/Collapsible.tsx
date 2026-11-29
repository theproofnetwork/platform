'use client';

import { X } from 'lucide-react';
import { useRef } from 'react';
import { cn } from './cn';

/** Stores whether a section is open in its cookie for a year, which the server reads on the next page load. */
export function rememberOpen(cookie: string, open: boolean): void {
  document.cookie = `${cookie}=${open ? '1' : '0'}; path=/; max-age=31536000; samesite=lax`;
}

const heading =
  'font-serif text-lg leading-snug font-normal [font-variant-caps:small-caps] text-ink cursor-pointer list-none [&::-webkit-details-marker]:hidden';

/**
 * A section that folds away under its heading, and remembers whether it was
 * left open in a cookie the server reads (`cookies().get(cookie)`), so the
 * page renders it that way with no flash. A preference only: no account, no
 * API. From acceptodds.
 *
 * With `dismiss`, the heading shows only while folded: open, the section
 * folds away by a × in its top right corner instead, labelled `dismiss`.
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
  /** The × button's label: fold by it, the heading hidden while open. */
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
        className={cn('mt-7 mb-2', heading, summaryClassName, dismiss && 'group-open:hidden')}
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
      <div ref={body} className={cn(dismiss && 'relative')}>
        {children}
        {dismiss && (
          <button
            type="button"
            aria-label={dismiss}
            title={dismiss}
            className="absolute top-0 right-0 flex size-9 cursor-pointer items-center justify-center border border-rule bg-card text-subtle hover:border-ink hover:text-ink"
            onClick={() => toggle(false)}
          >
            <X aria-hidden="true" strokeWidth={2} className="size-5" />
          </button>
        )}
      </div>
    </details>
  );
}
