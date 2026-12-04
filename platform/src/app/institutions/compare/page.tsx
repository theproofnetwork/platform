import type { Metadata } from 'next';
import Link from 'next/link';
import { Fragment, Suspense } from 'react';
import { InstitutionMark } from '@/components/InstitutionMark';
import { TableSkeleton } from '@/components/Skeleton';
import { Button, EmptyState, NativeSelect, ScrollArea, Table, TableBody, Td, Th } from '@/components/ui';
import { compactMoney } from '@/lib/format';
import {
  COMPARE_KEYS,
  COMPARE_MAX,
  institutionPath,
  institutionRows,
  institutionsPath,
  namesToCompare,
  ranksOf,
} from '@/lib/institutions';
import { userPath } from '@/lib/paths';
import { institutionLogoNames } from '@/server/institution-logos';
import { bestTrader, institutionTotals } from '@/server/institution-stats';
import { Gain } from '../Gain';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Compare institutions · qedmarket' };

type Search = Record<string, string | string[] | undefined>;

/**
 * Institutions side by side (#362): up to four, named in `?a=`, `?b=`, `?c=` and `?d=`, each by its name as the ranking of
 * institutions gives it. The numbers are the institution page's, in columns. A name that isn't an institution the
 * ranking shows is told as "no such institution", whether it is unknown or hidden (#370), and is left out.
 *
 * A gain over time is not drawn: nothing stores a trader's net worth by day, and working it out from the orders and
 * the prices of each day is not cheap. The heading and the sentence need no read and show at once (#289).
 */
export default async function ComparePage({ searchParams }: { searchParams: Promise<Search> }) {
  const names = namesToCompare(await searchParams);
  return (
    <main>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">
        Compare institutions
      </h1>
      <p className="mb-4 text-center text-[15px] text-subtle">
        Up to {COMPARE_MAX} side by side.{' '}
        <Link href={institutionsPath} className="underline">
          All institutions
        </Link>
      </p>
      <Suspense key={names.join('\n')} fallback={<TableSkeleton rows={8} />}>
        <Comparison names={names} />
      </Suspense>
      <p className="mt-4 text-center font-sans text-xs text-faint">
        People who hide their institution on their account still count in these numbers. Amounts are rounded.
      </p>
    </main>
  );
}

async function Comparison({ names }: { names: string[] }) {
  const [totals, logos] = await Promise.all([institutionTotals(), institutionLogoNames()]);
  const listed = new Set(totals.map((t) => t.name));
  const chosen = names.filter((n) => listed.has(n));
  const missing = names.filter((n) => !listed.has(n));
  const rows = institutionRows(totals);
  const columns = await Promise.all(
    chosen.map(async (name) => ({
      row: rows.find((r) => r.name === name)!,
      ranks: ranksOf(totals, name)!,
      best: await bestTrader(name),
    })),
  );
  return (
    <>
      <Picker options={totals.map((t) => t.name)} chosen={chosen} />
      {missing.map((n) => (
        <p key={n} className="mb-2 text-center text-sm text-muted">
          No institution called “{n}”.
        </p>
      ))}
      {columns.length < 2 ? (
        <EmptyState className="text-center">
          {totals.length < 2 ? 'There are not two institutions to compare yet.' : 'Pick two to compare.'}
        </EmptyState>
      ) : (
        <ScrollArea>
          <Table>
            <thead>
              <tr>
                <Th className="w-40">&nbsp;</Th>
                {columns.map((c) => (
                  <Th key={c.row.name} numeric className="group pl-5 whitespace-normal">
                    <InstitutionMark name={c.row.name} logos={logos} className="mr-1.5" />
                    <Link href={institutionPath(c.row.name)} className="hover:underline">
                      {c.row.name}
                    </Link>
                  </Th>
                ))}
              </tr>
            </thead>
            <TableBody>
              <Line label="Traders">{columns.map((c) => c.row.traders)}</Line>
              <Line label="Total gain">
                {columns.map((c) => (
                  <Gain key={c.row.name} micro={c.row.gainMicro} />
                ))}
              </Line>
              <Line label="Place by total gain">{columns.map((c) => `${c.ranks.total} of ${c.ranks.of}`)}</Line>
              <Line label="Average gain per trader">
                {columns.map((c) => (
                  <Gain key={c.row.name} micro={c.row.averageGainMicro} />
                ))}
              </Line>
              <Line label="Place by average gain">{columns.map((c) => `${c.ranks.average} of ${c.ranks.of}`)}</Line>
              <Line label="Accepted proofs">{columns.map((c) => c.row.proofs)}</Line>
              <Line label="Traded">{columns.map((c) => compactMoney(c.row.volumeMicro))}</Line>
              <Line label="Best trader">
                {columns.map((c) =>
                  c.best ? (
                    <Fragment key={c.row.name}>
                      <Link href={userPath(c.best.handle)} className="hover:underline">
                        @{c.best.handle}
                      </Link>{' '}
                      <Gain micro={c.best.gainMicro} />
                    </Fragment>
                  ) : (
                    <span key={c.row.name} className="text-faint">
                      —
                    </span>
                  ),
                )}
              </Line>
            </TableBody>
          </Table>
        </ScrollArea>
      )}
    </>
  );
}

/** One row: its label, then a cell for each institution. */
function Line({ label, children }: { label: string; children: React.ReactNode[] }) {
  return (
    <tr>
      <Td className="font-serif text-[15px] whitespace-normal">{label}</Td>
      {children.map((cell, i) => (
        <Td key={i} numeric className="pl-5">
          {cell}
        </Td>
      ))}
    </tr>
  );
}

/**
 * The choice of institutions: a plain form that asks this page again with `a` to `d`, so it works without JavaScript.
 * An empty choice leaves a place free.
 */
function Picker({ options, chosen }: { options: string[]; chosen: string[] }) {
  return (
    <form method="get" action="" className="mb-5 flex flex-wrap items-end justify-center gap-3 font-sans text-[13px]">
      {COMPARE_KEYS.map((key, i) => (
        <label key={key} className="flex flex-col gap-1 text-muted">
          {String.fromCharCode(65 + i)}
          <NativeSelect name={key} defaultValue={chosen[i] ?? ''} className="max-w-56">
            <option value="">—</option>
            {options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </NativeSelect>
        </label>
      ))}
      <Button type="submit" variant="primary" size="md">
        Compare
      </Button>
    </form>
  );
}
