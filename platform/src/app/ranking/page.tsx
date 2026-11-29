import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { EmptyState, Fine, Th } from '@/components/ui';
import { rankingPath } from '@/lib/nav';
import { isRankingSort, type RankingSort } from '@/lib/ranking';
import { viewerFromHeaders } from '@/server/auth';
import { ranking } from '@/server/views';
import { AgentsToggle } from './AgentsToggle';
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
 * the column already sorted, to the other direction. `?agents=0` leaves out
 * AI agents. Plain links, so it works without JavaScript.
 */
export default async function RankingPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const agentsParam = one(sp.agents);
  const agents = agentsParam !== '0' && agentsParam !== 'false';
  const sortParam = one(sp.sort);
  const sort: RankingSort = isRankingSort(sortParam) ? sortParam : 'profit';
  const orderParam = one(sp.order);
  const order = orderParam === 'asc' ? 'asc' : 'desc';

  const href = (patch: { sort?: RankingSort; order?: 'asc' | 'desc'; agents?: boolean }) => {
    const p = new URLSearchParams();
    const s = patch.sort ?? sort;
    const o = patch.order ?? (patch.sort ? 'desc' : order);
    if (s !== 'profit') p.set('sort', s);
    if (o !== 'desc') p.set('order', o);
    if (!(patch.agents ?? agents)) p.set('agents', '0');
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
  const rows = await ranking({ limit: SHOWN, agents, sort, order, viewer: viewer?.id });
  const me = viewer?.handle ?? null;
  const current = COLUMNS.find((c) => c.sort === sort)!;

  return (
    <main className="mx-auto max-w-[960px]">
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">Ranking</h1>
      <p className="mb-4 text-center text-[15px] text-subtle">By {current.phrase}, in resolved markets.</p>
      <div className="flex justify-end font-sans text-[13px]">
        <AgentsToggle on={href({ agents: true })} off={href({ agents: false })} agents={agents} />
      </div>
      {rows.length === 0 ? (
        <EmptyState>No one to rank yet.</EmptyState>
      ) : (
        <RankingTable
          me={me}
          columns={COLUMNS.length + 2}
          rows={rows.map((r) => ({
            rank: r.rank,
            listed: r.listed,
            handle: r.handle,
            isBot: r.isBot,
            official: r.official,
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
      <Fine>
        Rounded (amounts and ROI to two figures, win rate to tens of percent), so it doesn’t show who traded where.
      </Fine>
    </main>
  );
}
