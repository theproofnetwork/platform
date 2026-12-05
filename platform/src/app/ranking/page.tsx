import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';
import { BlockSkeleton, TableSkeleton } from '@/components/Skeleton';
import { FilterBar, type ChoiceOption, type FilterField } from '@/components/FilterBar';
import { EmptyState, Th } from '@/components/ui';
import { hrefWith, joinWords, many } from '@/lib/filters';
import { rankingPath } from '@/lib/nav';
import { isRankingSort, type RankingSort } from '@/lib/ranking';
import { viewerFromHeaders } from '@/server/auth';
import { institutionLogoNames } from '@/server/institution-logos';
import { rankedInstitutions, ranking } from '@/server/views';
import { RankingSwitch } from '@/app/institutions/RankingSwitch';
import { ShareDialog } from '@/components/ShareDialog';
import { rankingShare } from '@/lib/ranking-share';
import { shareMetadata } from '@/server/share-metadata';
import { pageUrl } from '@/server/site';
import { RankingTable } from './RankingRows';
import { RANKING_COLUMNS } from './rank-columns';

export const dynamic = 'force-dynamic';

/**
 * What a pasted link to the ranking shows (#361): the order and the boards in its address, and its image
 * (`./image`). Read from the address as the page reads it; a sort or order it doesn't have is the default.
 */
export async function generateMetadata({ searchParams }: { searchParams: Promise<Search> }): Promise<Metadata> {
  const sp = await searchParams;
  const sortParam = one(sp.sort);
  const sort: RankingSort = isRankingSort(sortParam) ? sortParam : 'netWorth';
  const order = one(sp.order) === 'asc' ? 'asc' : 'desc';
  const institutions = many(sp.institution).map((i) => i.slice(0, 200));
  const trader = one(sp.trader)?.trim().slice(0, 100) || null;
  const share = rankingShare({ sort, order, institutions, trader }, COLUMNS.find((c) => c.sort === sort)!.phrase);
  return shareMetadata({
    title: 'Ranking · qedmarket',
    description: `${share.text}. Who is ahead on qedmarket.`,
    path: share.path,
    imagePath: share.imagePath,
    alt: `${share.text}: the top five`,
  });
}

/** Rows shown; the API gives up to 500. */
const SHOWN = 500;

const COLUMNS = RANKING_COLUMNS;

/** The order the page starts with; an address names an order only when it is another. */
const DEFAULTS = { sort: 'netWorth', order: 'desc' };

type Search = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * The traders' ranking (issues #77, #262), what `GET /api/v1/ranking` returns: every account, by net worth (#268,
 * the default), realised profit in resolved markets (#356), win rate, volume and accepted proofs,
 * each a column to sort by. A heading links to that order, the most first; on
 * the column already sorted, to the other direction. Plain links, so it works
 * without JavaScript. Everyone is ranked alike: an agent trades on its person's
 * account, so there is no agent to leave out (#171).
 *
 * `?institution=` is that institution's board (#239): its accounts, ranked among themselves; given more than once
 * (`?institution=A&institution=B`), the accounts from any of them. On everyone's, a column names each trader's
 * institution, linking to its board. Nobody opts out (#262). `?trader=` keeps the traders whose
 * handle or name has those words, each at the rank it has among everyone on the board (#336).
 *
 * A filter bar above the table (`FilterBar`, #336) sets the board and the trader and the order: chips for what is
 * set, "Filter by" and "Order by". The address holds all of it, so the bar is always as the address says.
 */
export default async function RankingPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const sortParam = one(sp.sort);
  const institutions = many(sp.institution).map((i) => i.slice(0, 200));
  const trader = one(sp.trader)?.trim().slice(0, 100) || null;
  const sort: RankingSort = isRankingSort(sortParam) ? sortParam : 'netWorth';
  const orderParam = one(sp.order);
  const order = orderParam === 'asc' ? 'asc' : 'desc';

  const href = (patch: { sort?: RankingSort; order?: 'asc' | 'desc' }) =>
    hrefWith(rankingPath, { sort, order, institution: institutions, trader }, patch, DEFAULTS);
  // A sort or order the ranking doesn't have (an old `sort=trades` link) goes to the address of the order
  // shown, so the address never names a column the page isn't sorted by.
  if (
    (sortParam !== undefined && !isRankingSort(sortParam)) ||
    (orderParam !== undefined && orderParam !== 'asc' && orderParam !== 'desc')
  )
    redirect(href({}));
  const current = COLUMNS.find((c) => c.sort === sort)!;
  const share = rankingShare({ sort, order, institutions, trader }, current.phrase);

  // The heading needs no read and shows at once (#289); the picker and the table stream in, each when read.
  return (
    <main>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">Ranking</h1>
      <p className="mb-4 text-center text-[15px] text-subtle">
        Everyone, by {current.phrase}
        {current.sort === 'netWorth'
          ? ', unrealised gains included'
          : current.sort === 'realised'
            ? ', in resolved markets'
            : ''}
        {institutions.length > 0 ? `, at ${joinWords(institutions, 'or')}` : ''}
        {trader ? `, matching “${trader}”` : ''}.
      </p>
      <RankingSwitch current="traders">
        {/* The link keeps the order, the boards and the search the address has (#361). */}
        <ShareDialog url={pageUrl(share.path)} text={share.text} title="Share this ranking" boxed />
      </RankingSwitch>
      <Suspense fallback={<BlockSkeleton className="mb-4 h-8 w-full" />}>
        <Bar institutions={institutions} trader={trader} sort={sort} order={order} />
      </Suspense>
      {/* Keyed by the order, the board and the search: another one shows the placeholder rather than the old table. */}
      <Suspense
        key={`${sort}|${order}|${JSON.stringify(institutions)}|${trader ?? ''}`}
        fallback={<TableSkeleton rows={15} />}
      >
        <Board institutions={institutions} trader={trader} sort={sort} order={order} href={href} />
      </Suspense>
    </main>
  );
}

/**
 * The filter bar: the boards (the institutions with anyone ranked, the viewer's first; any number, an account is from
 * one of them) and the trader, and the order. The institution filter is left out when there is no institution to
 * choose and none is chosen.
 */
async function Bar({
  institutions: chosen,
  trader,
  sort,
  order,
}: {
  institutions: string[];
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
    ...chosen.filter((c) => !institutions.some((i) => i.name === c)).map((c) => ({ value: c, label: c })),
    ...institutions
      .filter((i) => i.name !== yours)
      .map((i) => ({ value: i.name, label: i.name, hint: String(i.traders) })),
  ];
  const fields: FilterField[] = [
    ...(options.length > 0
      ? [
          {
            kind: 'choice' as const,
            key: 'institution',
            label: 'Institution',
            values: chosen,
            // An account is from one institution, so a trader is on a board or on another: any of them.
            combine: { value: 'or' as const },
            options,
          },
        ]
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
        value: sort,
        defaultValue: DEFAULTS.sort,
        options: COLUMNS.map((c) => ({ value: c.sort, label: c.label, title: c.title })),
        direction: { key: 'order', value: order, default: 'desc', labels: { desc: 'Most first', asc: 'Least first' } },
      }}
    />
  );
}

/** The table itself. */
async function Board({
  institutions,
  trader,
  sort,
  order,
  href,
}: {
  institutions: string[];
  trader: string | null;
  sort: RankingSort;
  order: 'asc' | 'desc';
  href: (patch: { sort?: RankingSort; order?: 'asc' | 'desc' }) => string;
}) {
  const [session, logos] = await Promise.all([viewerFromHeaders(await headers()), institutionLogoNames()]);
  const viewer = session?.account;
  // The viewer's own row comes too, listed or not, which only the viewer sees (#78).
  const rows = await ranking({
    limit: SHOWN,
    agents: true,
    sort,
    order,
    viewer: viewer?.id,
    institution: institutions.length > 0 ? institutions : undefined,
    trader: trader ?? undefined,
  });
  const me = viewer?.handle ?? null;
  // A column of institutions on everyone's board, or on several; on one institution's own, every row would say the same.
  const withInstitution = institutions.length !== 1;
  const at = joinWords(institutions, 'or');

  return (
    <>
      {rows.length === 0 ? (
        <EmptyState>
          {trader
            ? `No one${at ? ` at ${at}` : ''} matches “${trader}”.`
            : at
              ? `No one at ${at} is on the ranking yet.`
              : 'No one to rank yet.'}
        </EmptyState>
      ) : (
        <RankingTable
          me={me}
          withInstitution={withInstitution}
          logos={[...logos]}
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
            realisedMicro: r.realisedMicro === null ? null : r.realisedMicro.toString(),
            winRate: r.winRate,
            volumeMicro: r.volumeMicro.toString(),
            openedMarkets: r.openedMarkets,
            proofs: r.proofs,
          }))}
          sorted={sort}
          head={
            // The headings sort by plain links; on a phone the rows are blocks (#333) and "Order by" above sorts.
            <thead className="max-sm:hidden">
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
