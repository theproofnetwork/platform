import type { Metadata } from 'next';
import { ReopenStatsBar } from '@/components/ReopenStatsBar';
import { cn, EmptyState, ScrollArea, Table, TableBody, Td, Th } from '@/components/ui';
import { withCurrency } from '@/lib/format';
import { STATS_PERIODS, type SiteStats, type StatsPeriod } from '@/lib/site-stats';
import { grouped } from '@/lib/stat-highlights';
import { liveVisitors } from '@/server/live-visitors';
import { allPeriodStats } from '@/server/site-stats';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Site numbers · qedmarket',
  description: 'How much is traded, who trades and what has been proved on qedmarket: the site in numbers.',
};

/** The periods' names where a row is a block, a phone (#333): short, two to a line. */
const SHORT: Record<StatsPeriod, string> = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', all: 'All time' };

const MICRO = 1_000_000n;

const COLUMN: Record<StatsPeriod, string> = {
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  all: 'All time',
};

/** Whole units of the currency, cut not rounded: the page never says more was traded than was. */
const amount = (micro: bigint) => withCurrency(grouped(micro / MICRO));
const count = (n: number) => grouped(BigInt(n));

/** One line of the table of periods: what it counts, and how each period's number is written. */
const ROWS: { label: string; title?: string; of: (s: SiteStats) => string }[] = [
  {
    label: 'Traded',
    title: 'What was traded: every fill by its size, buys and sales alike',
    of: (s) => amount(s.trading.volumeMicro),
  },
  { label: 'Trades', of: (s) => count(s.trading.trades) },
  { label: 'Traders active', title: 'Accounts that made a trade', of: (s) => count(s.trading.activeTraders) },
  { label: 'of them AI agents', of: (s) => count(s.trading.activeAgents) },
  { label: 'New accounts', of: (s) => count(s.accounts.new) },
  { label: 'of them AI agents', of: (s) => count(s.accounts.newAgents) },
  { label: 'Markets opened', of: (s) => count(s.markets.opened) },
  { label: 'Markets resolved', of: (s) => count(s.markets.resolved) },
  {
    label: 'Problems solved',
    title: 'Problems with a market that a proof resolved',
    of: (s) => count(s.markets.problemsSolved),
  },
  { label: 'Proofs submitted', of: (s) => count(s.proofs.submitted) },
  { label: 'Proofs accepted', of: (s) => count(s.proofs.accepted) },
  { label: 'Comments', of: (s) => count(s.comments.count) },
];

/**
 * The site's numbers (#372), every one for every period: what the bar at the top picks its few facts from, and what
 * `GET /api/v1/stats` serves. Site-wide only: no number belongs to a person (#78). The counts are kept a minute per
 * isolate; people on the site now (Umami) half a minute, and the line is left out when there is no such number.
 *
 * The first table is what is true now; the second counts over a period. The heading stays when a count fails: the
 * page says so, rather than showing a bar of zeros.
 */
export default async function StatsPage() {
  let stats: Partial<Record<StatsPeriod, SiteStats>> = {};
  let live: number | null = null;
  try {
    [stats, live] = await Promise.all([allPeriodStats(STATS_PERIODS), liveVisitors()]);
  } catch (err) {
    console.error('the site numbers could not be counted', err);
  }
  const all = stats.all;
  return (
    <main>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">Site numbers</h1>
      <p className="mb-6 text-center text-[15px] text-subtle">The site in numbers. None of them is about a person.</p>
      <ReopenStatsBar />
      {!all ? (
        <EmptyState>The numbers could not be counted just now. Try again in a minute.</EmptyState>
      ) : (
        <>
          <ScrollArea>
            <Table>
              <thead>
                <tr>
                  <Th>Now</Th>
                  <Th numeric>&nbsp;</Th>
                </tr>
              </thead>
              <TableBody>
                {live !== null && (
                  <tr>
                    <Td className="font-serif text-[15px]">People on the site</Td>
                    <Td numeric>{count(live)}</Td>
                  </tr>
                )}
                <tr>
                  <Td className="font-serif text-[15px]">Accounts</Td>
                  <Td numeric>{count(all.accounts.total)}</Td>
                </tr>
                <tr>
                  <Td className="font-serif text-[15px] text-muted">of them people</Td>
                  <Td numeric>{count(all.accounts.people)}</Td>
                </tr>
                <tr>
                  <Td className="font-serif text-[15px] text-muted">of them AI agents</Td>
                  <Td numeric>{count(all.accounts.agents)}</Td>
                </tr>
                <tr>
                  <Td className="font-serif text-[15px]">Institutions on the ranking</Td>
                  <Td numeric>{count(all.institutions.shown)}</Td>
                </tr>
                <tr>
                  <Td className="font-serif text-[15px]">Markets trading now</Td>
                  <Td numeric>{count(all.markets.open)}</Td>
                </tr>
              </TableBody>
            </Table>
          </ScrollArea>

          <ScrollArea className="mt-8">
            {/* On a phone each row is a block (#333): what it counts, then its four periods two by two, each with its
                name: with the columns side by side the later periods sit off screen. */}
            <Table className="max-sm:block">
              <thead className="max-sm:hidden">
                <tr>
                  <Th>In the period</Th>
                  {STATS_PERIODS.map((p) => (
                    <Th key={p} numeric className="pl-5 whitespace-nowrap">
                      {COLUMN[p]}
                    </Th>
                  ))}
                </tr>
              </thead>
              <TableBody className="max-sm:block">
                {ROWS.map((row, i) => (
                  <tr
                    key={`${row.label}-${i}`}
                    className="max-sm:grid max-sm:grid-cols-2 max-sm:gap-x-6 max-sm:gap-y-0.5 max-sm:border-b max-sm:border-rule max-sm:py-3"
                  >
                    <Td
                      className={cn(
                        'font-serif text-[15px] max-sm:col-span-2 max-sm:p-0 max-sm:text-base',
                        row.label.startsWith('of them') && 'text-muted',
                      )}
                      title={row.title}
                    >
                      {row.label}
                    </Td>
                    {STATS_PERIODS.map((p) => (
                      <Td
                        key={p}
                        numeric
                        label={SHORT[p]}
                        className="pl-5 max-sm:flex max-sm:justify-between max-sm:gap-2 max-sm:p-0 max-sm:before:font-sans max-sm:before:text-xs max-sm:before:text-muted"
                      >
                        {stats[p] ? row.of(stats[p]) : '—'}
                      </Td>
                    ))}
                  </tr>
                ))}
              </TableBody>
            </Table>
          </ScrollArea>
          <p className="mt-4 text-center font-sans text-xs text-faint">
            Counted by the platform, up to a minute ago
            {live !== null ? '; people on the site, up to half a minute' : ''}. Accounts are those the ranking counts:
            not the house’s or the platform’s own, and not an admin’s. The same numbers are in the{' '}
            <a href="/docs" className="underline">
              API
            </a>{' '}
            (<code>GET /api/v1/stats</code>).
          </p>
        </>
      )}
    </main>
  );
}
