import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { OUTCOME } from '@/components/outcome';
import { positionChange, type OutcomeLabel, type PositionJson } from '@/components/market-types';
import { PositionsTable } from '@/components/PositionsTable';
import { SendMoney } from '@/components/SendMoney';
import { Button, EmptyState, Fine, SectionHeading, Table, TableBody, TableCaption, Td, Th } from '@/components/ui';
import { CURRENCY, day, clock, money, pct, shares, signedMoney, signedPctOf } from '@/lib/format';
import { marketPath, tradePath } from '@/lib/paths';
import { viewerFromHeaders } from '@/server/auth';
import { sendableMicro } from '@/server/transfers';
import { accountOrders, accountPositions, accountTransfers } from '@/server/views';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Portfolio · qedmarket' };

/** Trades per page of the history. */
const TRADES_PAGE = 25;
/** Transfers per page of their history (issue #70). */
const TRANSFERS_PAGE = 25;

const pnlClass = (v: bigint) => (v === 0n ? '' : v < 0n ? 'text-down' : 'text-up');

/**
 * The viewer's portfolio, after acceptodds' `/portfolio`: what they have
 * (cash, what their positions would sell for now, and how those stand
 * against what they cost), the positions themselves, each sellable in part
 * or in full, every trade they made, newest first, paged with plain
 * links, and the money they sent and received (issue #70), paged apart.
 * What `GET /api/v1/me/positions`, `/me/orders` and `/me/transfers` return.
 */
export default async function PortfolioPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const viewer = await viewerFromHeaders(await headers());
  if (!viewer) redirect('/sign-in?next=%2Fportfolio');
  const { account } = viewer;
  const query = await searchParams;
  const param = (name: string) => {
    const raw = query[name];
    return (Array.isArray(raw) ? raw[0] : raw) || undefined;
  };
  const cursor = param('cursor');
  const transfersCursor = param('transfers');
  /** This page with one of its two cursors changed, keeping the other. */
  const pageHref = (change: { cursor?: string | null; transfers?: string | null }) => {
    const next = new URLSearchParams();
    const c = change.cursor === undefined ? cursor : change.cursor;
    const t = change.transfers === undefined ? transfersCursor : change.transfers;
    if (c) next.set('cursor', c);
    if (t) next.set('transfers', t);
    const qs = next.toString();
    return qs ? `/portfolio?${qs}` : '/portfolio';
  };
  const [held, trades, sent, sendable] = await Promise.all([
    accountPositions(account.id),
    accountOrders(account.id, { cursor, limit: TRADES_PAGE }),
    accountTransfers(account.id, { cursor: transfersCursor, limit: TRANSFERS_PAGE }),
    sendableMicro(account),
  ]);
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
        <p className="text-[15px] text-subtle">
          Your cash, what your positions in open markets would sell for now, and how they stand against what they cost.
        </p>
        <div className="overflow-x-auto">
          <Table>
            <TableCaption>
              <b>Table 1.</b> Your holdings now, in {CURRENCY}.
            </TableCaption>
            <thead>
              <tr>
                <Th numeric>Cash</Th>
                <Th numeric className="pl-6">
                  Positions<sup>a</sup>
                </Th>
                <Th numeric className="pl-6">
                  Net worth
                </Th>
                <Th numeric className="pl-6">
                  Unrealized P&amp;L<sup>b</sup>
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
        </div>
        <Fine>
          <sup>a</sup> What selling every position in an open market would pay now, slippage included; not the
          positions’ mark.
          {waiting.length > 0 &&
            ` ${waiting.length === 1 ? 'One position is' : `${waiting.length} positions are`} in a market past its due date, waiting for its verdict, and not counted.`}{' '}
          <sup>b</sup> That against what those positions cost.
        </Fine>
      </section>

      <section className="mt-10">
        <SectionHeading className="mb-1">Open positions</SectionHeading>
        <p className="text-[15px] text-subtle">
          The outcomes you hold shares in. Each share pays {money(1_000_000n, 0)} if its outcome wins. You can sell all
          of a position or part of it while its market is open.
        </p>
        {positions.length === 0 ? (
          <EmptyState>
            No open positions. Pick a problem on the{' '}
            <Button asChild variant="link">
              <Link href="/">markets</Link>
            </Button>{' '}
            page to trade.
          </EmptyState>
        ) : (
          <PositionsTable
            positions={positions}
            showProblem
            caption={
              <>
                <b>Table 2.</b> Your open positions, the newest market first.
              </>
            }
          />
        )}
      </section>

      <section className="mt-10">
        <SectionHeading className="mb-1">Trade history</SectionHeading>
        <p className="text-[15px] text-subtle">Every trade you made, newest first.</p>
        {trades.items.length === 0 ? (
          <EmptyState>No trades yet.</EmptyState>
        ) : (
          <>
            <div className="overflow-x-auto">
              <Table>
                <TableCaption>
                  <b>Table 3.</b> Your trades{cursor ? ', older' : ''}.
                </TableCaption>
                <thead>
                  <tr>
                    <Th>When</Th>
                    <Th className="pl-4">Trade</Th>
                    <Th numeric className="pl-6">
                      Shares
                    </Th>
                    <Th numeric className="pl-6">
                      Price<sup>c</sup>
                    </Th>
                    <Th numeric className="pl-6">
                      Amount<sup>d</sup>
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
            </div>
            <Fine>
              <sup>c</sup> Average price per share of the trade. <sup>d</sup> What it did to your cash, in {CURRENCY}: a
              buy spends, a sale pays.
            </Fine>
            {(cursor || trades.nextCursor) && (
              <nav aria-label="Pages" className="mt-3 flex justify-center gap-6 font-serif text-sm">
                {cursor && (
                  <Button asChild variant="quiet">
                    <Link href={pageHref({ cursor: null })}>← newest</Link>
                  </Button>
                )}
                {trades.nextCursor && (
                  <Button asChild variant="quiet">
                    <Link href={pageHref({ cursor: trades.nextCursor })} rel="next">
                      older →
                    </Link>
                  </Button>
                )}
              </nav>
            )}
          </>
        )}
      </section>

      <section className="mt-10">
        <SectionHeading className="mb-1">Transfers</SectionHeading>
        <p className="text-[15px] text-subtle">
          Money you sent to other traders and received from them, newest first. Only the two sides of a transfer see it.
          Find a trader by handle or name to send them some (or use the form on their profile).
        </p>
        <SendMoney self={account.handle} sendableMicro={sendable.toString()} className="mt-3 mb-4 max-w-sm" />
        {sent.items.length === 0 ? (
          <EmptyState>No transfers yet.</EmptyState>
        ) : (
          <>
            <div className="overflow-x-auto">
              <Table>
                <TableCaption>
                  <b>Table 4.</b> Your transfers{transfersCursor ? ', older' : ''}.
                </TableCaption>
                <thead>
                  <tr>
                    <Th>When</Th>
                    <Th className="pl-4">Transfer</Th>
                    <Th numeric className="pl-6">
                      Amount<sup>e</sup>
                    </Th>
                  </tr>
                </thead>
                <TableBody>
                  {sent.items.map((t) => {
                    const out = t.direction === 'sent';
                    return (
                      <tr key={t.id}>
                        <Td className="whitespace-nowrap text-muted">
                          {day(t.createdAt)} {clock(t.createdAt)}
                        </Td>
                        <Td className="w-full max-w-0 pl-4">
                          <span className="block truncate">
                            {out ? 'To' : 'From'} <bdi>{t.counterparty.displayName}</bdi>{' '}
                            <span className="text-muted">@{t.counterparty.handle}</span>
                            {t.counterparty.isBot && <span className="text-muted"> (agent)</span>}
                          </span>
                          {t.note && (
                            <span className="block truncate text-muted" title={t.note}>
                              “<bdi>{t.note}</bdi>”
                            </span>
                          )}
                        </Td>
                        <Td numeric className={`pl-6 ${out ? '' : 'text-up'}`}>
                          {signedMoney(out ? -t.amountMicro : t.amountMicro)}
                        </Td>
                      </tr>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
            <Fine>
              <sup>e</sup> What it did to your cash, in {CURRENCY}.
            </Fine>
            {(transfersCursor || sent.nextCursor) && (
              <nav aria-label="Pages of transfers" className="mt-3 flex justify-center gap-6 font-serif text-sm">
                {transfersCursor && (
                  <Button asChild variant="quiet">
                    <Link href={pageHref({ transfers: null })}>← newest</Link>
                  </Button>
                )}
                {sent.nextCursor && (
                  <Button asChild variant="quiet">
                    <Link href={pageHref({ transfers: sent.nextCursor })} rel="next">
                      older →
                    </Link>
                  </Button>
                )}
              </nav>
            )}
          </>
        )}
      </section>
    </main>
  );
}
