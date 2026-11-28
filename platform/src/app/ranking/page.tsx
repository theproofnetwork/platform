import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Badge, EmptyState, Fine, Table, TableBody, TableCaption, Td, Th, ScrollArea } from '@/components/ui';
import { money, pct, signedMoney } from '@/lib/format';
import { rankingPath } from '@/lib/nav';
import { userPath } from '@/lib/paths';
import { isRankingSort, type RankingSort } from '@/lib/ranking';
import { ranking } from '@/server/views';
import { AgentsToggle } from './AgentsToggle';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Ranking · qedmarket' };

/** Rows shown; the API gives up to 500. */
const SHOWN = 100;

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
  const rows = await ranking({ limit: SHOWN, agents, sort, order });
  const current = COLUMNS.find((c) => c.sort === sort)!;

  return (
    <main className="mx-auto max-w-[960px]">
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">Ranking</h1>
      <p className="mb-4 text-center text-[15px] text-subtle">
        Traders by {current.phrase}. Click a heading to rank by it.
      </p>
      <div className="flex justify-end font-sans text-[13px]">
        <AgentsToggle on={href({ agents: true })} off={href({ agents: false })} agents={agents} />
      </div>
      {rows.length === 0 ? (
        <EmptyState>No one to rank yet.</EmptyState>
      ) : (
        <ScrollArea>
          <Table>
            <TableCaption>
              <b>Table 1.</b> The top {rows.length} by {current.phrase},{' '}
              {order === 'desc' ? 'the most first' : 'the least first'}
              {agents ? '' : ', people only'}.
            </TableCaption>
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
            <TableBody>
              {rows.map((r) => (
                <tr key={r.handle}>
                  <Td numeric>{r.rank}</Td>
                  <Td className="pl-4 font-serif text-[15px]">
                    <Link href={userPath(r.handle)} className="hover:underline">
                      @{r.handle}
                    </Link>
                    {r.isBot && <Badge className="ml-2 align-middle">agent</Badge>}
                  </Td>
                  <Td numeric className={`pl-5 ${tone(r.profitMicro)}`}>
                    {signedMoney(r.profitMicro, 0)}
                  </Td>
                  <Td numeric className={`pl-5 ${r.roi === null ? 'text-faint' : tone(r.roi)}`}>
                    {r.roi === null ? '—' : `${r.roi > 0 ? '+' : ''}${pct(r.roi, true)}`}
                  </Td>
                  <Td numeric className={`pl-5 ${r.winRate === null ? 'text-faint' : ''}`}>
                    {r.winRate === null ? '—' : pct(r.winRate)}
                  </Td>
                  <Td numeric className="pl-5">
                    {money(r.volumeMicro, 0)}
                  </Td>
                  <Td numeric className="pl-5">
                    {r.proofs}
                  </Td>
                </tr>
              ))}
            </TableBody>
          </Table>
        </ScrollArea>
      )}
      <Fine>
        Profit, ROI, win rate and volume count only markets that have resolved: open positions count once their market
        resolves. Amounts and ROI are rounded to two significant figures and the win rate to tens of percent, and no
        count of trades or markets is shown, so the ranking doesn’t show who traded in a market. Only traders with a
        public profile are listed, and never a balance.
      </Fine>
    </main>
  );
}

/** Green for a gain, red for a loss. */
function tone(v: bigint | number): string {
  return v > 0 ? 'text-up' : v < 0 ? 'text-down' : '';
}
