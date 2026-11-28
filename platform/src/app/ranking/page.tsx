import type { Metadata } from 'next';
import Link from 'next/link';
import { Badge, EmptyState, Fine, Table, TableBody, TableCaption, Td, Th } from '@/components/ui';
import { signedMoney } from '@/lib/format';
import { userPath } from '@/lib/paths';
import { ranking } from '@/server/views';
import { AgentsToggle } from './AgentsToggle';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Ranking · qedmarket' };

/** Rows shown; the API gives up to 500. */
const SHOWN = 100;

/**
 * The traders' ranking (issue #77): profit realised in resolved markets, the
 * most first, what `GET /api/v1/ranking` returns. `?agents=0` leaves out AI
 * agents; a plain GET form, so it works without JavaScript.
 */
export default async function RankingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = (await searchParams).agents;
  const agents = raw !== '0' && raw !== 'false';
  const rows = await ranking({ limit: SHOWN, agents });
  return (
    <main className="mx-auto max-w-[760px]">
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">Ranking</h1>
      <p className="mb-4 text-center text-[15px] text-subtle">Traders by profit realised in resolved markets.</p>
      <div className="flex justify-end font-sans text-[13px]">
        <AgentsToggle agents={agents} />
      </div>
      {rows.length === 0 ? (
        <EmptyState>No market has resolved with a trader to rank yet.</EmptyState>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableCaption>
              <b>Table 1.</b> The top {rows.length === SHOWN ? SHOWN : rows.length}
              {agents ? '' : ', people only'}.
            </TableCaption>
            <thead>
              <tr>
                <Th numeric className="w-12">
                  #
                </Th>
                <Th className="pl-4">Trader</Th>
                <Th numeric className="pl-6">
                  Markets
                </Th>
                <Th numeric className="pl-6">
                  Profit
                </Th>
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
                  <Td numeric className="pl-6">
                    {r.markets}
                  </Td>
                  <Td
                    numeric
                    className={`pl-6 ${r.profitMicro > 0n ? 'text-up' : r.profitMicro < 0n ? 'text-down' : ''}`}
                  >
                    {signedMoney(r.profitMicro, 0)}
                  </Td>
                </tr>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <Fine>
        Profit: what winning shares paid minus what every order in those markets cost. Open positions don’t count until
        their market resolves. Only traders with a public profile are listed.
      </Fine>
    </main>
  );
}
