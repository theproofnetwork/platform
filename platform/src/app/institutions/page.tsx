import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Suspense } from 'react';
import { FilterBar, type FilterField } from '@/components/FilterBar';
import { TableSkeleton } from '@/components/Skeleton';
import { EmptyState, ScrollArea, Table, TableBody, Td, Th } from '@/components/ui';
import { hrefWith, nameMatches } from '@/lib/filters';
import {
  compareInstitutionsPath,
  DEFAULT_INSTITUTION_SORT,
  institutionPath,
  institutionsPath,
  INSTITUTION_SORT_PHRASES,
  isInstitutionSort,
  type InstitutionSort,
} from '@/lib/institutions';
import { ShareDialog } from '@/components/ShareDialog';
import { institutionsShare } from '@/lib/ranking-share';
import { viewerFromHeaders } from '@/server/auth';
import { shareMetadata } from '@/server/share-metadata';
import { pageUrl } from '@/server/site';
import { institutionRanking } from '@/server/institution-stats';
import { Gain } from './Gain';
import { RankingSwitch } from './RankingSwitch';

export const dynamic = 'force-dynamic';

/** What a pasted link to the ranking of institutions shows (#361): its order, and its image (`./image`). */
export async function generateMetadata({ searchParams }: { searchParams: Promise<Search> }): Promise<Metadata> {
  const sp = await searchParams;
  const sortParam = one(sp.sort);
  const sort: InstitutionSort = isInstitutionSort(sortParam) ? sortParam : DEFAULT_INSTITUTION_SORT;
  const order = one(sp.order) === 'asc' ? 'asc' : 'desc';
  const find = one(sp.institution)?.trim().slice(0, 100) || null;
  const share = institutionsShare({ sort, order, find }, INSTITUTION_SORT_PHRASES[sort]);
  return shareMetadata({
    title: 'Institutions · qedmarket',
    description: `${share.text}.`,
    path: share.path,
    imagePath: share.imagePath,
    alt: `${share.text}: the top five`,
  });
}

/** The columns that rank, in order, with what each heading says and means. */
const COLUMNS: { sort: InstitutionSort; phrase: string; label: string; title: string }[] = [
  {
    sort: 'total',
    phrase: 'total gain',
    label: 'Total gain',
    title: 'What all its traders gained, added up, rounded',
  },
  {
    sort: 'average',
    phrase: 'average gain per trader',
    label: 'Average gain',
    title: 'What a trader from it gained on average (net worth minus what was given), rounded',
  },
  { sort: 'proofs', phrase: 'accepted proofs', label: 'Proofs', title: 'Proofs of its traders that passed' },
];

/** The order the page starts with; an address names an order only when it is another. */
const DEFAULTS = { sort: DEFAULT_INSTITUTION_SORT, order: 'desc' };

type Search = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * The ranking of institutions (#362): each institution the traders' ranking shows, against the others, by the total
 * gain (the default), the average gain per trader or the accepted proofs, with how many traders each has. Each name links to its page. A heading links to that order, the most first; on the column
 * already sorted, to the other direction: plain links, so it works without JavaScript.
 *
 * The rank is a place under the sorted column and stays when the other direction is shown, or when `?institution=`
 * keeps the institutions with those words in their name. People who hide their institution (#370) are counted in the
 * figures, as the page says.
 *
 * The heading and the bar need no read and show at once (#289); the table streams in when it is read.
 */
export default async function InstitutionsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const sortParam = one(sp.sort);
  const find = one(sp.institution)?.trim().slice(0, 100) || null;
  const sort: InstitutionSort = isInstitutionSort(sortParam) ? sortParam : DEFAULT_INSTITUTION_SORT;
  const orderParam = one(sp.order);
  const order = orderParam === 'asc' ? 'asc' : 'desc';

  const href = (patch: { sort?: InstitutionSort; order?: 'asc' | 'desc' }) =>
    hrefWith(institutionsPath, { sort, order, institution: find }, patch, DEFAULTS);
  // A sort or order the page doesn't have goes to the address of the order shown.
  if (
    (sortParam !== undefined && !isInstitutionSort(sortParam)) ||
    (orderParam !== undefined && orderParam !== 'asc' && orderParam !== 'desc')
  )
    redirect(href({}));
  const current = COLUMNS.find((c) => c.sort === sort)!;
  const share = institutionsShare({ sort, order, find }, current.phrase);

  const fields: FilterField[] = [
    { kind: 'text', key: 'institution', label: 'Institution', value: find, placeholder: 'Name' },
  ];

  return (
    <main>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">Institutions</h1>
      <p className="mb-4 text-center text-[15px] text-subtle">
        By {current.phrase}
        {find ? `, matching “${find}”` : ''}.
      </p>
      <RankingSwitch current="institutions">
        <ShareDialog url={pageUrl(share.path)} text={share.text} title="Share the ranking of institutions" boxed />
      </RankingSwitch>
      <FilterBar
        className="mb-4"
        path={institutionsPath}
        fields={fields}
        order={{
          sortKey: 'sort',
          value: sort,
          defaultValue: DEFAULTS.sort,
          options: COLUMNS.map((c) => ({ value: c.sort, label: c.label, title: c.title })),
          direction: {
            key: 'order',
            value: order,
            default: 'desc',
            labels: { desc: 'Most first', asc: 'Least first' },
          },
        }}
      />
      {/* Keyed by the order and the search: another one shows the placeholder rather than the old table. */}
      <Suspense key={`${sort}|${order}|${find ?? ''}`} fallback={<TableSkeleton rows={10} />}>
        <Board sort={sort} order={order} find={find} href={href} />
      </Suspense>
      <p className="mt-4 text-center font-sans text-xs text-faint">
        A total favours big institutions: order by the average gain to compare them by their traders.{' '}
        <Link href={compareInstitutionsPath} className="underline">
          Compare institutions
        </Link>
        . People who hide their institution on their account still count in these numbers; they are not listed on its
        page.
      </p>
    </main>
  );
}

async function Board({
  sort,
  order,
  find,
  href,
}: {
  sort: InstitutionSort;
  order: 'asc' | 'desc';
  find: string | null;
  href: (patch: { sort?: InstitutionSort; order?: 'asc' | 'desc' }) => string;
}) {
  const [viewer, all] = await Promise.all([viewerFromHeaders(await headers()), institutionRanking(sort, order)]);
  const yours = viewer?.account.institution ?? null;
  // Searched after they are ranked, so an institution found keeps its place.
  const rows = find ? all.filter((r) => nameMatches(find, r.name)) : all;
  if (rows.length === 0)
    return <EmptyState>{find ? `No institution matches “${find}”.` : 'No institution to rank yet.'}</EmptyState>;
  return (
    <ScrollArea>
      <Table>
        <thead>
          <tr>
            <Th numeric className="w-10">
              #
            </Th>
            <Th className="pl-4">Institution</Th>
            <Th numeric className="pl-5" title="How many traders are from it">
              Traders
            </Th>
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
        <TableBody>
          {rows.map((r) => {
            const you = r.name === yours;
            return (
              <tr
                key={r.name}
                className={you ? 'bg-highlight font-semibold' : undefined}
                aria-current={you ? 'true' : undefined}
              >
                <Td numeric>{r.rank}</Td>
                <Td className="pl-4 font-serif text-[15px]">
                  <Link href={institutionPath(r.name)} className="hover:underline">
                    {r.name}
                  </Link>
                  {you && <span className="ml-2 font-sans text-xs font-normal text-muted">yours</span>}
                </Td>
                <Td numeric className="pl-5">
                  {r.traders}
                </Td>
                <Td numeric className="pl-5">
                  <Gain micro={r.gainMicro} />
                </Td>
                <Td numeric className="pl-5">
                  <Gain micro={r.averageGainMicro} />
                </Td>
                <Td numeric className="pl-5">
                  {r.proofs}
                </Td>
              </tr>
            );
          })}
        </TableBody>
      </Table>
    </ScrollArea>
  );
}
