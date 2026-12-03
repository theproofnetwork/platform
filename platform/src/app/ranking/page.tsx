import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';
import { BlockSkeleton, TableSkeleton } from '@/components/Skeleton';
import { FilterBar, type ChoiceOption, type FilterField } from '@/components/FilterBar';
import { EmptyState, Th } from '@/components/ui';
import { hrefWith } from '@/lib/filters';
import { rankingPath } from '@/lib/nav';
import { isRankingSort, type RankingSort } from '@/lib/ranking';
import { viewerFromHeaders } from '@/server/auth';
import { rankedInstitutions, ranking } from '@/server/views';
import { RankingTable } from './RankingRows';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Ranking · qedmarket' };

/** Rows shown; the API gives up to 500. */
const SHOWN = 500;

/** The columns, in order, with what each heading says and means. */
const COLUMNS: { sort: RankingSort; phrase: string; label: string; title: string }[] = [
  {
    sort: 'netWorth',
    phrase: 'net worth',
    label: 'Net worth',
    title: 'Cash plus what open positions would sell for now, as the navbar counts it',
  },
  {
    sort: 'profit',
    phrase: 'what they earned',
    label: 'Earned',
    title:
      'Net worth (cash plus what open positions would sell for now) minus what the account was given: unrealised gains count',
  },
  { sort: 'roi', phrase: 'return', label: 'Return', title: 'What it earned over what it was given' },
  {
    sort: 'winRate',
    phrase: 'win rate',
    label: 'Win rate',
    title: 'The share of resolved markets traded that made a profit',
  },
  { sort: 'volume', phrase: 'volume', label: 'Volume', title: 'Orders in every market, by size' },
  { sort: 'proofs', phrase: 'accepted proofs', label: 'Proofs', title: 'Submitted proofs that passed' },
];

/** The order the page starts with; an address names an order only when it is another. */
const DEFAULTS = { sort: 'netWorth', order: 'desc' };

type Search = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * The traders' ranking (issues #77, #262), what `GET /api/v1/ranking` returns: every account, by net worth (#268,
 * the default), what it earned (unrealised gains included), return, win rate, volume and accepted proofs,
 * each a column to sort by. A heading links to that order, the most first; on
 * the column already sorted, to the other direction. Plain links, so it works
 * without JavaScript. Everyone is ranked alike: an agent trades on its person's
 * account, so there is no agent to leave out (#171).
 *
 * `?institution=` is that institution's board (#239): its accounts, ranked among themselves; on everyone's, a column
 * names each trader's institution, linking to its board. Nobody opts out (#262). `?trader=` keeps the traders whose
 * handle or name has those words, each at the rank it has among everyone on the board (#336).
 *
 * A filter bar above the table (`FilterBar`, #336) sets the board and the trader and the order: chips for what is
 * set, "Filter by" and "Order by". The address holds all of it, so the bar is always as the address says.
 */
export default async function RankingPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const sortParam = one(sp.sort);
  const institution = one(sp.institution)?.trim().slice(0, 200) || null;
  const trader = one(sp.trader)?.trim().slice(0, 100) || null;
  const sort: RankingSort = isRankingSort(sortParam) ? sortParam : 'netWorth';
  const orderParam = one(sp.order);
  const order = orderParam === 'asc' ? 'asc' : 'desc';

  const href = (patch: { sort?: RankingSort; order?: 'asc' | 'desc' }) =>
    hrefWith(rankingPath, { sort, order, institution, trader }, patch, DEFAULTS);
  // A sort or order the ranking doesn't have (an old `sort=trades` link) goes to the address of the order
  // shown, so the address never names a column the page isn't sorted by.
  if (
    (sortParam !== undefined && !isRankingSort(sortParam)) ||
    (orderParam !== undefined && orderParam !== 'asc' && orderParam !== 'desc')
  )
    redirect(href({}));
  const current = COLUMNS.find((c) => c.sort === sort)!;

  // The heading needs no read and shows at once (#289); the picker and the table stream in, each when read.
  return (
    <main>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">Ranking</h1>
      <p className="mb-4 text-center text-[15px] text-subtle">
        Everyone, by {current.phrase}
        {current.sort === 'profit' || current.sort === 'netWorth' ? ', unrealised gains included' : ''}
        {institution ? `, at ${institution}` : ''}
        {trader ? `, matching “${trader}”` : ''}.
      </p>
      <Suspense fallback={<BlockSkeleton className="mb-4 h-8 w-full" />}>
        <Bar institution={institution} trader={trader} sort={sort} order={order} />
      </Suspense>
      {/* Keyed by the order, the board and the search: another one shows the placeholder rather than the old table. */}
      <Suspense key={`${sort}|${order}|${institution ?? ''}|${trader ?? ''}`} fallback={<TableSkeleton rows={15} />}>
        <Board institution={institution} trader={trader} sort={sort} order={order} href={href} />
      </Suspense>
    </main>
  );
}

/**
 * The filter bar: the board (the institutions with anyone ranked, the viewer's first) and the trader, and the order.
 * The institution filter is left out when there is no institution to choose and none is chosen.
 */
async function Bar({
  institution,
  trader,
  sort,
  order,
}: {
  institution: string | null;
  trader: string | null;
  sort: RankingSort;
  order: 'asc' | 'desc';
}) {
  const [viewer, institutions] = await Promise.all([viewerFromHeaders(await headers()), rankedInstitutions()]);
  const yours = viewer?.account.institution ?? null;
  const mine = institutions.find((i) => i.name === yours);
  const options: ChoiceOption[] = [
    ...(mine ? [{ value: mine.name, label: mine.name, hint: `yours, ${mine.traders}` }] : []),
    // An institution that isn't in the list (an old link) stays chosen, so the bar never hides the board shown.
    ...(institution && !institutions.some((i) => i.name === institution)
      ? [{ value: institution, label: institution }]
      : []),
    ...institutions
      .filter((i) => i.name !== yours)
      .map((i) => ({ value: i.name, label: i.name, hint: String(i.traders) })),
  ];
  const fields: FilterField[] = [
    ...(options.length > 0
      ? [{ kind: 'choice' as const, key: 'institution', label: 'Institution', value: institution, options }]
      : []),
    { kind: 'text', key: 'trader', label: 'Trader', value: trader, placeholder: 'Handle or name' },
  ];
  return (
    <FilterBar
      className="mb-4"
      path={rankingPath}
      fields={fields}
      order={{
        sortKey: 'sort',
        dirKey: 'order',
        value: sort,
        dir: order,
        defaultValue: DEFAULTS.sort,
        defaultDir: 'desc',
        options: COLUMNS.map((c) => ({ value: c.sort, label: c.label, title: c.title })),
        dirLabels: { desc: 'Most first', asc: 'Least first' },
      }}
    />
  );
}

/** The table itself. */
async function Board({
  institution,
  trader,
  sort,
  order,
  href,
}: {
  institution: string | null;
  trader: string | null;
  sort: RankingSort;
  order: 'asc' | 'desc';
  href: (patch: { sort?: RankingSort; order?: 'asc' | 'desc' }) => string;
}) {
  const viewer = (await viewerFromHeaders(await headers()))?.account;
  // The viewer's own row comes too, listed or not, which only the viewer sees (#78).
  const rows = await ranking({
    limit: SHOWN,
    agents: true,
    sort,
    order,
    viewer: viewer?.id,
    institution: institution ?? undefined,
    trader: trader ?? undefined,
  });
  const me = viewer?.handle ?? null;
  // A column of institutions on everyone's board; on an institution's own, every row would say the same.
  const withInstitution = institution === null;

  return (
    <>
      {rows.length === 0 ? (
        <EmptyState>
          {trader
            ? `No one${institution ? ` at ${institution}` : ''} matches “${trader}”.`
            : institution
              ? `No one at ${institution} is on the ranking yet.`
              : 'No one to rank yet.'}
        </EmptyState>
      ) : (
        <RankingTable
          me={me}
          withInstitution={withInstitution}
          // A search shows what it found, none folded under a button.
          all={trader !== null}
          columns={COLUMNS.length + (withInstitution ? 3 : 2)}
          rows={rows.map((r) => ({
            rank: r.rank,
            listed: r.listed,
            handle: r.handle,
            isBot: r.isBot,
            official: r.official,
            institution: r.institution,
            institutionHidden: r.institutionHidden,
            netWorthMicro: r.netWorthMicro.toString(),
            profitMicro: r.profitMicro.toString(),
            roi: r.roi,
            winRate: r.winRate,
            volumeMicro: r.volumeMicro.toString(),
            proofs: r.proofs,
          }))}
          head={
            <thead>
              <tr>
                <Th numeric className="w-10">
                  #
                </Th>
                <Th className="pl-4">Trader</Th>
                {withInstitution && <Th className="pl-4">Institution</Th>}
                {COLUMNS.map((c) => {
                  const on = c.sort === sort;
                  return (
                    <Th
                      key={c.sort}
                      numeric
                      className="pl-5 whitespace-nowrap"
                      aria-sort={on ? (order === 'desc' ? 'descending' : 'ascending') : undefined}
                    >
                      <Link
                        href={on ? href({ order: order === 'desc' ? 'asc' : 'desc' }) : href({ sort: c.sort })}
                        title={c.title}
                        className={on ? 'text-ink underline' : 'hover:underline'}
                      >
                        {c.label}
                        <span aria-hidden="true" className="ml-0.5 inline-block w-2.5 text-[10px]">
                          {on ? (order === 'desc' ? '▼' : '▲') : ''}
                        </span>
                      </Link>
                    </Th>
                  );
                })}
              </tr>
            </thead>
          }
        />
      )}
    </>
  );
}
