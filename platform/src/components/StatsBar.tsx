'use client';

import { X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import {
  closedCookieValue,
  STATS_BANNER_COOKIE,
  STATS_BANNER_FADE_MS,
  STATS_BANNER_FORGET_DAYS,
  STATS_BANNER_TURN_MS,
} from '@/lib/stats-banner';
import { statsPath } from '@/lib/nav';
import { highlightPages } from '@/lib/stat-highlights';
import { Button } from './ui';
import { cn } from './ui/cn';

const SEPARATOR = ' · ';

/** Whether the viewer asked for less motion: false on the server, read after mount, and followed when it changes. */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}

/**
 * One line of facts, taking turns when there is more than fits: the sets in `pages` come one after another, each
 * fading out and the next fading in. With one set, or for a viewer who asked for less motion, or while the pointer
 * or the keyboard is on the bar, it stays on the first (or the current) one: nothing moves unasked, and a text
 * that changes by itself can always be held still (WCAG 2.2.2).
 */
function Facts({
  pages,
  paused,
  reduced,
  className,
}: {
  pages: string[][];
  paused: boolean;
  reduced: boolean;
  className: string;
}) {
  const [page, setPage] = useState(0);
  const [faded, setFaded] = useState(false);
  const turning = pages.length > 1 && !paused && !reduced;

  useEffect(() => {
    if (!turning) return;
    let swap: ReturnType<typeof setTimeout> | undefined;
    const turn = setInterval(() => {
      setFaded(true);
      swap = setTimeout(() => {
        setPage((p) => (p + 1) % pages.length);
        setFaded(false);
      }, STATS_BANNER_FADE_MS);
    }, STATS_BANNER_TURN_MS);
    return () => {
      clearInterval(turn);
      clearTimeout(swap);
      setFaded(false);
    };
  }, [turning, pages.length]);

  return (
    <p
      className={cn(
        'min-w-0 truncate transition-opacity motion-reduce:transition-none',
        faded ? 'opacity-0' : 'opacity-100',
        className,
      )}
      style={{ transitionDuration: `${STATS_BANNER_FADE_MS}ms` }}
    >
      {pages[page % pages.length].join(SEPARATOR)}
    </p>
  );
}

/**
 * The bar itself, from the facts the server chose (`StatsBanner`): one line high, a link to all the numbers, and a
 * close button. Closing keeps it closed for a week, and it then comes back only for a fact it was not showing: the
 * cookie the server reads holds when it was closed and which facts (`keys`). Up to three facts side by side on a
 * wide screen; on a narrow one the same facts one at a time, since three would not fit a line.
 *
 * Both layouts are in the page, and the stylesheet shows one: choosing by the width in script would paint the wide
 * one first on a phone. A line that is too long is cut with an ellipsis rather than wrapped, so the bar's height
 * never changes.
 */
export function StatsBar({
  facts,
  keys,
  wide,
  narrow,
}: {
  facts: string[];
  /** The facts as the cookie names them (`factToken`), in the same order. */
  keys: string[];
  wide: number;
  narrow: number;
}) {
  const [closed, setClosed] = useState(false);
  const [held, setHeld] = useState(false);
  const reduced = usePrefersReducedMotion();
  if (closed) return null;

  function close() {
    // Remembered for a month: the server holds it closed for the first week and then only lets it back for new facts.
    document.cookie = `${STATS_BANNER_COOKIE}=${closedCookieValue(Date.now(), keys)}; path=/; max-age=${STATS_BANNER_FORGET_DAYS * 86_400}; samesite=lax`;
    setClosed(true);
  }

  return (
    <div
      role="region"
      aria-label="The site in numbers"
      className="border-b border-rule bg-highlight font-sans text-[13px] text-subtle"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      <div className="mx-auto flex h-8 max-w-6xl items-center gap-3 px-4 max-sm:h-11 sm:px-6">
        <div className="min-w-0 flex-1">
          <Facts pages={highlightPages(facts, wide)} paused={held} reduced={reduced} className="hidden sm:block" />
          <Facts pages={highlightPages(facts, narrow)} paused={held} reduced={reduced} className="sm:hidden" />
        </div>
        <Link
          href={statsPath}
          className="shrink-0 whitespace-nowrap text-muted hover:text-ink hover:underline max-sm:flex max-sm:h-11 max-sm:items-center"
        >
          All numbers
        </Link>
        <Button
          variant="ghost"
          size="text"
          aria-label="Close this bar for a week"
          title="Close for a week. The Site numbers page opens it again."
          onClick={close}
          className="shrink-0 p-1 max-sm:-mr-3 max-sm:p-3.5"
        >
          <X aria-hidden="true" strokeWidth={1.5} className="size-4" />
        </Button>
      </div>
    </div>
  );
}
