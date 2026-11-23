'use client';

import Link from 'next/link';
import { Countdown } from '@/components/DueIn';
import { colorOf } from '@/components/PriceChart';
import type { MarketJson } from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { day, pct } from '@/lib/format';
import { cn, RuledList, SectionHeading } from '@/components/ui';

/**
 * Every market on this page's challenge and verifier, one row per due date,
 * soonest first, each with its line's colour in the price chart. The page's own market is marked; the others link to theirs.
 * Shown only when there is more than one.
 */
export function DueDates({ current, markets }: { current: string; markets: MarketJson[] }) {
  if (markets.length < 2) return null;
  const rows = markets.toSorted((a, b) => a.dueAt.localeCompare(b.dueAt));
  return (
    <section aria-labelledby="due-dates" className="mx-auto mt-8 max-w-[480px]">
      <SectionHeading as="h2" id="due-dates" className="mb-2">
        Due dates
      </SectionHeading>
      <RuledList>
        {rows.map((m, i) => {
          const here = m.id === current;
          const body = (
            <>
              {/* The line's colour in the chart above, which lists them in the same order. */}
              <span aria-hidden style={{ color: colorOf(i) }}>
                ━
              </span>
              <span className="w-28 shrink-0">{day(m.dueAt)}</span>
              <span className="min-w-0 flex-1 truncate font-sans text-xs text-muted">
                <Note market={m} />
              </span>
              <Price market={m} />
            </>
          );
          return (
            <li key={m.id}>
              {here ? (
                <div aria-current="page" className="-mx-2 flex items-center gap-3 bg-highlight px-2 py-2 font-semibold">
                  {body}
                </div>
              ) : (
                <Link
                  href={`/markets/${m.slug}`}
                  className="-mx-2 flex items-center gap-3 px-2 py-2 hover:bg-highlight/60"
                >
                  {body}
                </Link>
              )}
            </li>
          );
        })}
      </RuledList>
    </section>
  );
}

function Note({ market }: { market: MarketJson }) {
  if (market.status === 'open') return <Countdown at={market.dueAt} />;
  if (market.status === 'closed') return <>closed, verifying</>;
  return <>resolved</>;
}

function Price({ market }: { market: MarketJson }) {
  const resolved = market.status === 'resolved' ? market.resolvedOutcome : null;
  if (resolved)
    return (
      <span className={cn('w-20 shrink-0 text-right font-mono', OUTCOME[resolved].text)}>
        {resolved.toUpperCase()} ✓
      </span>
    );
  const yes = market.outcomes.find((o) => o.label === 'yes') ?? market.outcomes[0];
  return (
    <span className="w-20 shrink-0 text-right font-mono">
      {yes ? pct(yes.price) : '—'}
      <span className="ml-1 font-sans text-[10px] font-normal text-muted">YES</span>
    </span>
  );
}
