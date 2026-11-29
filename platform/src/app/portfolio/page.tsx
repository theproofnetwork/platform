import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { OUTCOME } from '@/components/outcome';
import { positionChange, type OutcomeLabel, type PositionJson } from '@/components/market-types';
import { PositionsTable } from '@/components/PositionsTable';
import {
  Button,
  EmptyState,
  FootnoteList,
  FootnoteRef,
  Footnotes,
  SectionHeading,
  Table,
  TableBody,
  Td,
  Th,
  ScrollArea,
} from '@/components/ui';
import { day, clock, money, pct, shares, signedMoney, signedPctOf } from '@/lib/format';
import { marketPath, tradePath } from '@/lib/paths';
import { viewerFromHeaders } from '@/server/auth';
import { MySubmissions, type MySubmission } from '@/components/MySubmissions';
import { toWire } from '@/server/api/http';
import { accountOrders, accountPositions, listSubmissions, problemsOfSubmissions } from '@/server/views';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Portfolio · qedmarket' };

/** Trades per page of the history. */
const TRADES_PAGE = 25;
/** The newest submissions shown; each links to its page. */
const SUBMISSIONS_SHOWN = 50;

const pnlClass = (v: bigint) => (v === 0n ? '' : v < 0n ? 'text-down' : 'text-up');

/**
 * The viewer's portfolio, after acceptodds' `/portfolio`: what they have
 * (cash, what their positions would sell for now, and how those stand
 * against what they cost), the positions themselves, each sellable in part
 * or in full, and every trade they made, newest first, paged with plain
 * links. What `GET /api/v1/me/positions` and `/me/orders` return.
 */
export default async function PortfolioPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const viewer = await viewerFromHeaders(await headers());
  if (!viewer) redirect('/sign-in?next=%2Fportfolio');
  const { account } = viewer;
  const raw = (await searchParams).cursor;
  const cursor = (Array.isArray(raw) ? raw[0] : raw) || undefined;
  const [held, trades, submitted] = await Promise.all([
    accountPositions(account.id),
    accountOrders(account.id, { cursor, limit: TRADES_PAGE }),
    listSubmissions({ accountId: account.id, limit: SUBMISSIONS_SHOWN }),
  ]);
  // Each submission with its problem (#78).
  const problemOf = await problemsOfSubmissions(submitted.items);
  const submissions: MySubmission[] = submitted.items.map((s) => ({
    ...(toWire(s) as MySubmission),
    problem: problemOf.get(`${s.challengeId}:${s.verifierId}`),
  }));
  // The API's wire form: what the client table reads.
  const positions: PositionJson[] = JSON.parse(
    JSON.stringify(held, (_, v) => (typeof v === 'bigint' ? v.toString() : v)),
  );

  const cash = BigInt(account.balanceMicro);
  // Only positions that can be sold have a sale value; the rest wait for their verdict.
  const open = positions.filter((p) => p.saleValueMicro !== null);
  const sellsFor = open.reduce((s, p) => s + BigInt(p.saleValueMicro!), 0n);
  const openBasis = open.reduce((s, p) => s + BigInt(p.costBasisMicro), 0n);
  const unrealized = open.reduce((s, p) => s + positionChange(p)!, 0n);
  const waiting = positions.filter((p) => p.saleValueMicro === null);

  return (
    <main className="mx-auto max-w-[900px]">
      <div className="mt-2 text-center">
        <h1 className="mb-1 text-[30px] leading-tight font-normal max-sm:text-2xl">Portfolio</h1>
        <div className="font-mono text-[13px] text-muted">
          <bdi>{account.displayName}</bdi>, @{account.handle}
        </div>
      </div>

      <section className="mt-10">
        <SectionHeading className="mb-1">Summary</SectionHeading>
        <Footnotes>
          <ScrollArea>
            <Table>
              <thead>
                <tr>
                  <Th numeric>Cash</Th>
                  <Th numeric className="pl-6">
                    Positions
                    <FootnoteRef k="a" />
                  </Th>
                  <Th numeric className="pl-6">
                    Net worth
                  </Th>
                  <Th numeric className="pl-6">
                    Unrealized P&amp;L
                    <FootnoteRef k="b" />
                  </Th>
                </tr>
              </thead>
              <TableBody>
                <tr>
                  <Td numeric>{money(cash)}</Td>
                  <Td numeric className="pl-6">
                    {money(sellsFor)}
                  </Td>
                  <Td numeric className="pl-6 font-semibold">
                    {money(cash + sellsFor)}
                  </Td>
                  <Td numeric className={`pl-6 ${pnlClass(unrealized)}`}>
                    {signedMoney(unrealized)}
                    {openBasis > 0n && (
                      <span className="ml-1 text-[11px] text-muted">({signedPctOf(unrealized, openBasis)})</span>
                    )}
                  </Td>
                </tr>
              </TableBody>
            </Table>
          </ScrollArea>
          <FootnoteList
            notes={[
              {
                k: 'a',
                text: `Sale value of your positions in open markets, after price impact.${
                  waiting.length > 0
                    ? ` Leaves out ${waiting.length === 1 ? 'one position' : `${waiting.length} positions`} awaiting a verdict.`
                    : ''
                }`,
              },
              { k: 'b', text: 'Sale value minus cost.' },
            ]}
          />
        </Footnotes>
      </section>

      <section className="mt-10">
        <SectionHeading className="mb-1">Open positions</SectionHeading>
        {positions.length === 0 ? (
          <EmptyState>
            No open positions. Pick a problem on the{' '}
            <Button asChild variant="link">
              <Link href="/markets">markets</Link>
            </Button>{' '}
            page to trade.
          </EmptyState>
        ) : (
          <PositionsTable positions={positions} showProblem />
        )}
      </section>

      {/* What the viewer submitted, to follow a proof while it waits for a verdict (#78). */}
      {submissions.length > 0 && (
        <section className="mt-10">
          <SectionHeading className="mb-1">Submissions</SectionHeading>
          <MySubmissions items={submissions} showProblem />
        </section>
      )}

      <section className="mt-10">
        <SectionHeading className="mb-1">Trade history</SectionHeading>
        {trades.items.length === 0 ? (
          <EmptyState>No trades yet.</EmptyState>
        ) : (
          <Footnotes>
            <ScrollArea>
              <Table>
                <thead>
                  <tr>
                    <Th>When</Th>
                    <Th className="pl-4">Trade</Th>
                    <Th numeric className="pl-6">
                      Shares
                    </Th>
                    <Th numeric className="pl-6">
                      Price
                      <FootnoteRef k="a" />
                    </Th>
                    <Th numeric className="pl-6">
                      Amount
                      <FootnoteRef k="b" />
                    </Th>
                  </tr>
                </thead>
                <TableBody>
                  {trades.items.map((t) => {
                    const sold = t.sharesMicro < 0n;
                    const size = sold ? -t.sharesMicro : t.sharesMicro;
                    const paid = sold ? -t.costMicro : t.costMicro;
                    return (
                      <tr key={t.id}>
                        <Td className="text-muted">
                          <Link href={tradePath(t.id)} className="hover:text-ink hover:underline">
                            {day(t.createdAt)} {clock(t.createdAt)}
                          </Link>
                        </Td>
                        <Td className="w-full max-w-0 pl-4">
                          <Link
                            href={marketPath({ number: t.problemNumber, slug: t.problemSlug }, t.marketSlug)}
                            className="block truncate font-serif text-[15px] text-ink hover:underline"
                            title={t.problemTitle}
                          >
                            {t.problemTitle}
                          </Link>
                          <span className="block">
                            {sold ? 'Sold' : 'Bought'}{' '}
                            <span className={OUTCOME[t.outcome as OutcomeLabel].text}>{t.outcome.toUpperCase()}</span>{' '}
                            <span className="text-muted">@ {t.marketLabel}</span>
                          </span>
                        </Td>
                        <Td numeric className="pl-6">
                          {shares(size, 2)}
                        </Td>
                        <Td numeric className="pl-6">
                          {size > 0n ? pct(Number(paid) / Number(size), true) : '—'}
                        </Td>
                        <Td numeric className={`pl-6 ${sold ? 'text-up' : ''}`}>
                          {signedMoney(-t.costMicro)}
                        </Td>
                      </tr>
                    );
                  })}
                </TableBody>
              </Table>
            </ScrollArea>
            <FootnoteList
              notes={[
                { k: 'a', text: 'Average price per share.' },
                { k: 'b', text: 'Change to your cash: a buy spends, a sale pays.' },
              ]}
            />
            {(cursor || trades.nextCursor) && (
              <nav aria-label="Pages" className="mt-3 flex justify-center gap-6 font-serif text-sm">
                {cursor && (
                  <Button asChild variant="quiet">
                    <Link href="/portfolio">← newest</Link>
                  </Button>
                )}
                {trades.nextCursor && (
                  <Button asChild variant="quiet">
                    <Link href={`/portfolio?cursor=${encodeURIComponent(trades.nextCursor)}`} rel="next">
                      older →
                    </Link>
                  </Button>
                )}
              </nav>
            )}
          </Footnotes>
        )}
      </section>
    </main>
  );
}
