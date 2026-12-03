'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ProblemCard } from '@/components/cards/Cards';
import type { CardJson } from '@/lib/cards';
import { Badge, Button } from '@/components/ui';

/** A row of the main list, as `/markets/more` sends it. */
export type MoreRow = { id: string; card: CardJson; creatorBanned: boolean };

/** Under a card whose market or challenge was made by a banned account (issue #80). */
export function CreatorBanned() {
  return (
    <Badge tone="down" className="relative z-10 mt-1.5 inline-block">
      creator banned
    </Badge>
  );
}

/**
 * Infinite scroll (#243): the main list's rows as the server rendered them, then each next page appended below as the
 * end comes within a screen of the viewport. Only the new page is read (`/markets/more`), never the rows already
 * shown, and nothing above the list is rendered again. The address keeps how many are shown (`?shown=`), so a reload
 * or the back button lands on the same list. Without JavaScript, "more →" is a plain link to that longer page.
 */
export function ScrollingList({
  children,
  ids,
  query,
  next: firstNext,
  shown: firstShown,
  max,
  moreHref,
}: {
  /** The rows rendered on the server. */
  children: ReactNode;
  /** Their ids, so a later page doesn't repeat one. */
  ids: string[];
  /** The list's search, status and sort, as a query string. */
  query: string;
  /** The cursor of the page after them, or `null` at the end. */
  next: string | null;
  /** How many rows the server rendered. */
  shown: number;
  /** Rows at most, as the address can ask for. */
  max: number;
  /** The longer page, for "more →" without JavaScript. */
  moreHref: string;
}) {
  const [rows, setRows] = useState<MoreRow[]>([]);
  const [next, setNext] = useState(firstNext);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const ref = useRef<HTMLAnchorElement>(null);
  // The cursor already asked for, so the observer asks for each page once.
  const requested = useRef<string | null>(null);
  const seen = useRef(new Set<string>(ids));
  const total = firstShown + rows.length;

  const loadMore = useCallback(async () => {
    if (!next || requested.current === next || total >= max) return;
    requested.current = next;
    setPending(true);
    setFailed(false);
    try {
      const params = new URLSearchParams(query);
      params.set('cursor', next);
      const res = await fetch(`/markets/more?${params}`, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(String(res.status));
      const page = (await res.json()) as { items: MoreRow[]; nextCursor: string | null };
      // A problem that moved up between pages could come twice: keep the first.
      const fresh = page.items.filter((r) => !seen.current.has(r.id) && (seen.current.add(r.id), true));
      setRows((prev) => [...prev, ...fresh]);
      setNext(page.nextCursor);
      // The address says how many are shown, as the page without JavaScript would; the router isn't involved, so
      // nothing is rendered again.
      const url = new URL(window.location.href);
      url.searchParams.set('shown', String(Math.min(max, firstShown + rows.length + fresh.length)));
      window.history.replaceState(window.history.state, '', url);
    } catch {
      // Let the link ask again.
      requested.current = null;
      setFailed(true);
    } finally {
      setPending(false);
    }
  }, [next, total, max, query, firstShown, rows.length]);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && void loadMore(), {
      rootMargin: '0px 0px 100% 0px',
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [loadMore]);

  return (
    <>
      {/* Two columns of wide cards (issue #77); one on a phone. */}
      <ul className="grid gap-3 md:grid-cols-2">
        {children}
        {rows.map((r) => (
          <li key={r.id} className="[&>article]:h-full">
            <ProblemCard card={r.card} size="wide">
              {r.creatorBanned && <CreatorBanned />}
            </ProblemCard>
          </li>
        ))}
      </ul>
      {next && total < max && (
        <nav aria-label="Pages" className="mt-3 flex justify-center font-serif text-sm">
          <Button asChild variant="quiet">
            <Link
              ref={ref}
              href={moreHref}
              rel="next"
              scroll={false}
              aria-busy={pending}
              onClick={(e) => {
                // With JavaScript, the next page is appended here rather than the whole page loaded again.
                e.preventDefault();
                void loadMore();
              }}
            >
              {pending ? 'loading…' : failed ? 'more → (try again)' : 'more →'}
            </Link>
          </Button>
        </nav>
      )}
      <span className="sr-only" role="status">
        {total} markets shown
      </span>
    </>
  );
}
