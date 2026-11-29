import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { OUTCOME } from '@/components/outcome';
import { positionChange, type OutcomeLabel, type PositionJson } from '@/components/market-types';
import { PositionsTable } from '@/components/PositionsTable';
import { SendMoney } from '@/components/SendMoney';
import { Button, EmptyState, Hint, SectionHeading, Table, TableBody, Td, Th, ScrollArea } from '@/components/ui';
import { day, clock, money, pct, shares, signedMoney, signedPctOf } from '@/lib/format';
import { marketPath, tradePath } from '@/lib/paths';
import { viewerFromHeaders } from '@/server/auth';
import { sendableMicro } from '@/server/transfers';
import { MySubmissions, type MySubmission } from '@/components/MySubmissions';
import { toWire } from '@/server/api/http';
import {
  accountOrders,
  accountPositions,
  accountSettlements,
  accountTransfers,
  listSubmissions,
  problemsOfSubmissions,
  readerOf,
} from '@/server/views';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Portfolio · qedmarket' };

/** Trades per page of the history. */
const TRADES_PAGE = 25;
/** Resolved markets shown; the rest are in `GET /api/v1/me/settlements`. */
const SETTLEMENTS_SHOWN = 25;
/** The newest submissions shown; each links to its page. */
const SUBMISSIONS_SHOWN = 50;
/** Transfers per page of their history (issue #70). */
const TRANSFERS_PAGE = 25;

const pnlClass = (v: bigint) => (v === 0n ? '' : v < 0n ? 'text-down' : 'text-up');

/**
 * The viewer's portfolio, after acceptodds' `/portfolio`: what they have
 * (cash, what their positions would sell for now, and how those stand
 * against what they cost), the positions themselves, each sellable in part
 * or in full, what resolved markets paid them (payouts and returned
 * collateral, issue #121), and every trade they made, newest first, paged
 * with plain links. What `GET /api/v1/me/positions`, `/me/settlements` and
 * `/me/orders` return.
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
  const [held, trades, settled, submitted, sent, sendable] = await Promise.all([
    accountPositions(account.id),
    accountOrders(account.id, { cursor, limit: TRADES_PAGE }),
    accountSettlements(account.id, { limit: SETTLEMENTS_SHOWN }),
    listSubmissions({ accountId: account.id, limit: SUBMISSIONS_SHOWN }, readerOf(viewer)),
    accountTransfers(account.id, { cursor: transfersCursor, limit: TRANSFERS_PAGE }),
    sendableMicro(account),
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
  const positionsHint = `Sale value of your positions in open markets, after price impact.${
    waiting.length > 0
      ? ` Leaves out ${waiting.length === 1 ? 'one position' : `${waiting.length} positions`} awaiting a verdict.`
      : ''
  }`;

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
        <>
          <ScrollArea>
            <Table>
              <thead>
                <tr>
                  <Th numeric>Cash</Th>
                  <Th numeric className="pl-6">
                    <Hint hint={positionsHint}>Positions</Hint>
                  </Th>
                  <Th numeric className="pl-6">
                    Net worth
                  </Th>
                  <Th numeric className="pl-6">
                    <Hint hint="Sale value minus cost.">Unrealized P&amp;L</Hint>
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
        </>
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
        <SectionHeading className="mb-1">Settlements</SectionHeading>
        <p className="text-[15px] text-subtle">
          What resolved markets paid you, the latest first: each position you held when its market resolved, and the
          collateral that came back from the markets you created. A market an admin voided reversed every order: it
          shows what the void gave back, or took back.
        </p>
        {settled.items.length === 0 ? (
          <EmptyState>No resolved markets yet.</EmptyState>
        ) : (
          <>
            <ScrollArea>
              <Table>
                <thead>
                  <tr>
                    <Th>Resolved</Th>
                    <Th className="pl-4">Settlement</Th>
                    <Th numeric className="pl-6">
                      <Hint hint="What it added to your cash: one unit per winning share, and what the market maker had left for a market you created.">
                        Paid
                      </Hint>
                    </Th>
                    <Th numeric className="pl-6">
                      <Hint hint="That against what the shares cost, or the collateral you put in.">Result</Hint>
                    </Th>
                  </tr>
                </thead>
                <TableBody>
                  {settled.items.flatMap((m) => {
                    const when = (
                      <Td className="text-muted">
                        {day(m.resolvedAt)} {clock(m.resolvedAt)}
                      </Td>
                    );
                    const market = (what: React.ReactNode) => (
                      <Td className="w-full max-w-0 pl-4">
                        <Link
                          href={marketPath({ number: m.problemNumber, slug: m.problemSlug }, m.marketSlug)}
                          className="block truncate font-serif text-[15px] text-ink hover:underline"
                          title={m.problemTitle}
                        >
                          {m.problemTitle}
                        </Link>
                        <span className="block">
                          {what}{' '}
                          <span className="text-muted">
                            @ {m.marketLabel},{' '}
                            {m.resolvedOutcome ? `resolved ${m.resolvedOutcome.toUpperCase()}` : 'voided'}
                          </span>
                        </span>
                      </Td>
                    );
                    const rows = m.positions.map((p) => {
                      const result = p.payoutMicro - p.costBasisMicro;
                      return (
                        <tr key={`${m.marketId}:${p.outcome}`} data-settlement="payout">
                          {when}
                          {market(
                            <>
                              {shares(p.sharesMicro, 2)}{' '}
                              <span className={OUTCOME[p.outcome as OutcomeLabel].text}>{p.outcome.toUpperCase()}</span>{' '}
                              {p.result}
                            </>,
                          )}
                          <Td numeric className={`pl-6 ${p.payoutMicro > 0n ? 'text-up' : ''}`}>
                            {money(p.payoutMicro)}
                          </Td>
                          <Td numeric className={`pl-6 ${pnlClass(result)}`}>
                            {signedMoney(result)}
                          </Td>
                        </tr>
                      );
                    });
                    if (m.refund) {
                      const result = m.refund.refundMicro - m.refund.stakeMicro;
                      rows.push(
                        <tr key={`${m.marketId}:refund`} data-settlement="refund">
                          {when}
                          {market(
                            <>
                              {m.refund.refundMicro < 0n ? 'Gain taken back' : 'Refunded'}, of{' '}
                              {money(m.refund.stakeMicro)} paid in net
                            </>,
                          )}
                          <Td numeric className={`pl-6 ${pnlClass(m.refund.refundMicro)}`}>
                            {signedMoney(m.refund.refundMicro)}
                          </Td>
                          <Td numeric className={`pl-6 ${pnlClass(result)}`}>
                            {signedMoney(result)}
                          </Td>
                        </tr>,
                      );
                    }
                    if (m.collateral) {
                      const result = m.collateral.returnedMicro - m.collateral.collateralMicro;
                      rows.push(
                        <tr key={`${m.marketId}:collateral`} data-settlement="collateral">
                          {when}
                          {market(<>Collateral returned, of {money(m.collateral.collateralMicro)}</>)}
                          <Td numeric className={`pl-6 ${m.collateral.returnedMicro > 0n ? 'text-up' : ''}`}>
                            {money(m.collateral.returnedMicro)}
                          </Td>
                          <Td numeric className={`pl-6 ${pnlClass(result)}`}>
                            {signedMoney(result)}
                          </Td>
                        </tr>,
                      );
                    }
                    return rows;
                  })}
                </TableBody>
              </Table>
            </ScrollArea>
            {settled.nextCursor && (
              <p className="mt-2 text-xs text-muted">
                The latest {SETTLEMENTS_SHOWN} markets only; all of them:{' '}
                <a href={`/api/v1/me/settlements`} className="underline">
                  GET /api/v1/me/settlements
                </a>
                .
              </p>
            )}
          </>
        )}
      </section>

      <section className="mt-10">
        <SectionHeading className="mb-1">Trade history</SectionHeading>
        {trades.items.length === 0 ? (
          <EmptyState>No trades yet.</EmptyState>
        ) : (
          <>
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
                      <Hint hint="Average price per share.">Price</Hint>
                    </Th>
                    <Th numeric className="pl-6">
                      Amount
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
            <ScrollArea>
              <Table>
                <thead>
                  <tr>
                    <Th>When</Th>
                    <Th className="pl-4">Transfer</Th>
                    <Th numeric className="pl-6">
                      <Hint hint="What it did to your cash.">Amount</Hint>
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
            </ScrollArea>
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
