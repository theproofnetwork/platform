import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { LinesSkeleton } from '@/components/Skeleton';
import { Button, EmptyState, RuledList, SearchInput } from '@/components/ui';
import { DueIn } from '@/components/DueIn';
import { submitPickerPath } from '@/lib/nav';
import { submitPath } from '@/lib/paths';
import { shortId } from '@/lib/problem-numbers';
import { normalizeSearch, SEARCH_MAX_LENGTH } from '@/lib/search';
import { listMarkets } from '@/server/views';
import { TitleText } from '@/components/TitleText';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Submit a proof · qedmarket' };

const SHOWN = 50;

/**
 * The header bar's Submit tab (issue #77): pick the problem to submit a proof
 * for. Problems with an open market, one row each, found with the home page's
 * search; each opens that problem's own submission form (`submitPath`, #68).
 */
export default async function SubmitPicker({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = (await searchParams).q;
  const q = normalizeSearch(Array.isArray(raw) ? raw[0] : raw) ?? undefined;
  return (
    <main>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">Submit a proof</h1>
      <p className="mb-5 text-center text-[15px] text-subtle">
        Pick the problem. An accepted proof resolves its open markets YES.
      </p>
      <form action={submitPickerPath} method="get" role="search" className="flex gap-2">
        <SearchInput
          live="navigate"
          name="q"
          defaultValue={q ?? ''}
          maxLength={SEARCH_MAX_LENGTH}
          aria-label="Search problems"
          placeholder="Search problems"
        />
        <Button type="submit" variant="secondary" size="md">
          Search
        </Button>
      </form>
      {/* The heading and the search show at once (#289); the problems stream in, again for each search. */}
      <Suspense key={q ?? ''} fallback={<LinesSkeleton lines={12} className="mt-5" />}>
        <Problems q={q} />
      </Suspense>
    </main>
  );
}

/** The problems with an open market, those the search finds. */
async function Problems({ q }: { q: string | undefined }) {
  const page = await listMarkets({ status: 'open', grouped: true, q, summary: true, limit: SHOWN });
  return page.items.length === 0 ? (
    <EmptyState>{q ? `No open problem matches “${q}”.` : 'No problem has an open market.'}</EmptyState>
  ) : (
    <RuledList className="mt-3 border-t-0">
      {page.items.map((m) => (
        <li
          key={m.problem.id}
          className="relative flex items-baseline gap-3 py-3 hover:bg-highlight/60 max-sm:flex-wrap"
        >
          <span className="w-12 shrink-0 font-mono text-xs text-faint">{shortId(m.problem.number)}</span>
          <Link
            href={submitPath(m.problem)}
            className="min-w-0 flex-1 truncate after:absolute after:inset-0 hover:underline"
          >
            <TitleText title={m.problem.title} />
          </Link>
          <span className="shrink-0 font-sans text-[13px] text-muted max-sm:w-full max-sm:pl-15">
            <DueIn at={m.dueAt.toISOString()} />
          </span>
        </li>
      ))}
    </RuledList>
  );
}
