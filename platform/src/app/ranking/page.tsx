import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { EmptyState, Th } from '@/components/ui';
import { rankingPath } from '@/lib/nav';
import { isRankingSort, type RankingSort } from '@/lib/ranking';
import { viewerFromHeaders } from '@/server/auth';
import { rankedInstitutions, ranking } from '@/server/views';
import { InstitutionPicker } from './InstitutionPicker';
import { RankingTable } from './RankingRows';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Ranking · qedmarket' };

/** Rows shown; the API gives up to 500. */
const SHOWN = 500;

/** The columns, in order, with what each heading says and means. */
const COLUMNS: { sort: RankingSort; phrase: string; label: string; title: string }[] = [
  {
    sort: 'profit',
    phrase: 'profit',
    label: 'Profit',
    title: 'Realised in resolved markets: winning shares paid minus what it all cost',
  },
  { sort: 'roi', phrase: 'ROI', label: 'ROI', title: 'Profit over what buying in those resolved markets cost' },
  {
    sort: 'winRate',
    phrase: 'win rate',
    label: 'Win rate',
    title: 'The share of resolved markets traded that made a profit',
  },
  { sort: 'volume', phrase: 'volume', label: 'Volume', title: 'Orders in resolved markets, by size' },
  { sort: 'proofs', phrase: 'accepted proofs', label: 'Proofs', title: 'Submitted proofs that passed' },
];

type Search = Record<string, string | string[] | undefined>;

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * The traders' ranking (issue #77), what `GET /api/v1/ranking` returns:
 * profit, ROI, win rate, volume and accepted proofs,
 * each a column to sort by. A heading links to that order, the most first; on
 * the column already sorted, to the other direction. Plain links, so it works
 * without JavaScript. Everyone is ranked alike: an agent trades on its person's
 * account, so there is no agent to leave out (#171).
 *
 * `?institution=` is that institution's board (#239): its accounts that show their institution, ranked among
 * themselves. A picker above the table chooses the board; on everyone's, a column names each trader's institution
 * when they show it, linking to its board.
 */
export default async function RankingPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const sortParam = one(sp.sort);
  const institution = one(sp.institution)?.trim().slice(0, 200) || null;
  const sort: RankingSort = isRankingSort(sortParam) ? sortParam : 'profit';
  const orderParam = one(sp.order);
  const order = orderParam === 'asc' ? 'asc' : 'desc';

  const href = (patch: { sort?: RankingSort; order?: 'asc' | 'desc' }) => {
    const p = new URLSearchParams();
    const s = patch.sort ?? sort;
    const o = patch.order ?? (patch.sort ? 'desc' : order);
    if (s !== 'profit') p.set('sort', s);
    if (o !== 'desc') p.set('order', o);
    if (institution) p.set('institution', institution);
    const q = p.toString();
    return q ? `${rankingPath}?${q}` : rankingPath;
  };
  // A sort or order the ranking doesn't have (an old `sort=trades` link) goes to the address of the order
  // shown, so the address never names a column the page isn't sorted by.
  if (
    (sortParam !== undefined && !isRankingSort(sortParam)) ||
    (orderParam !== undefined && orderParam !== 'asc' && orderParam !== 'desc')
  )
    redirect(href({}));
  const viewer = (await viewerFromHeaders(await headers()))?.account;
  // The viewer's own row comes too, listed or not, which only the viewer sees (#78).
  const [rows, institutions] = await Promise.all([
    ranking({ limit: SHOWN, agents: true, sort, order, viewer: viewer?.id, institution: institution ?? undefined }),
    rankedInstitutions(),
  ]);
  const me = viewer?.handle ?? null;
  // A column of institutions on everyone's board; on an institution's own, every row would say the same.
  const withInstitution = institution === null;
  const yours = viewer?.institution ?? null;
  const current = COLUMNS.find((c) => c.sort === sort)!;

  return (
    <main>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">Ranking</h1>
      <p className="mb-4 text-center text-[15px] text-subtle">
        By {current.phrase}, in resolved markets{institution ? `, at ${institution}` : ''}.
      </p>
      <InstitutionPicker
        current={institution}
        yours={yours}
        institutions={institutions}
        sort={sort === 'profit' ? null : sort}
        order={order === 'desc' ? null : order}
      />
      {viewer && !viewer.showOnRanking && (
        <p className="mt-1 font-sans text-xs text-muted">
          You&apos;re not shown on the ranking.{' '}
          <Link href="/account" className="underline">
            Turn it on
          </Link>{' '}
          to be listed.
        </p>
      )}
      {viewer && viewer.showOnRanking && yours && !viewer.showInstitution && (
        <p className="mt-1 font-sans text-xs text-muted">
          You don&apos;t show {yours} on the ranking.{' '}
          <Link href="/account" className="underline">
            Turn it on
          </Link>{' '}
          to be on its board.
        </p>
      )}
      {rows.length === 0 ? (
        <EmptyState>
          {institution ? `No one at ${institution} is on the ranking yet.` : 'No one to rank yet.'}
        </EmptyState>
      ) : (
        <RankingTable
          me={me}
          meHidden={viewer ? !viewer.showOnRanking : false}
          withInstitution={withInstitution}
          columns={COLUMNS.length + (withInstitution ? 3 : 2)}
          rows={rows.map((r) => ({
            rank: r.rank,
            listed: r.listed,
            handle: r.handle,
            isBot: r.isBot,
            official: r.official,
            institution: r.institution,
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
    </main>
  );
}
