import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { OUTCOME } from '@/components/outcome';
import { positionChange, type OutcomeLabel, type PositionJson } from '@/components/market-types';
import { PositionsTable } from '@/components/PositionsTable';
import { SendMoney } from '@/components/SendMoney';
import { Button, EmptyState, Hint, SectionHeading, Table, TableBody, Td, Th, ScrollArea } from '@/components/ui';
import { clock, day, money, pct, shares, showsAsZero, signedMoney, signedPctOf } from '@/lib/format';
import { marketPath, tradePath } from '@/lib/paths';
import { requireSessionCookie, signedInViewer } from '@/server/page-viewer';
import { BlockSkeleton, TableSkeleton } from '@/components/Skeleton';
import { sendableMicro } from '@/server/transfers';
import { TRANSFERS_ENABLED } from '@/lib/transfer-limits';
import { MySubmissions, type MySubmission } from '@/components/MySubmissions';
import { OpenOrders } from '@/components/OpenOrders';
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
/** Resolved markets per page of the settlements. */
const SETTLEMENTS_SHOWN = 25;

/** The newest submissions shown; each links to its page. */
const SUBMISSIONS_SHOWN = 50;
/** Transfers per page of their history (issue #70). */
const TRANSFERS_PAGE = 25;

/** Red or green, unless the amount shows as zero (#349). */
const pnlClass = (v: bigint) => (showsAsZero(v) ? '' : v < 0n ? 'text-down' : 'text-up');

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
  await requireSessionCookie(SIGN_IN);
  // The heading shows at once (#289); everything else is the viewer's, read from the database, and streams in.
  return (
    <main>
      <div className="mt-2 text-center">
        <h1 className="mb-1 text-[30px] leading-tight font-normal max-sm:text-2xl">Portfolio</h1>
        <Suspense fallback={<BlockSkeleton className="mx-auto h-4 w-48" />}>
          <Owner />
        </Suspense>
      </div>
      <Suspense fallback={<PortfolioSkeleton />}>
        <PortfolioContent query={await searchParams} />
      </Suspense>
    </main>
  );
}

const SIGN_IN = '/sign-in?next=%2Fportfolio';

/** Whose portfolio, under the heading. */
async function Owner() {
  const { account } = await signedInViewer(SIGN_IN);
  return (
    <div className="font-mono text-[13px] text-muted">
      <bdi>{account.displayName}</bdi>, @{account.handle}
    </div>
  );
}

/** The summary's row, then the positions' table, while they are read. */
function PortfolioSkeleton() {
  return (
    <div className="mt-10">
      <BlockSkeleton className="h-16 w-full" />
      <TableSkeleton rows={6} className="mt-10" />
    </div>
  );
}

async function PortfolioContent({ query }: { query: Record<string, string | string[] | undefined> }) {
  const viewer = await signedInViewer(SIGN_IN);
  const { account } = viewer;
  const param = (name: string) => {
    const raw = query[name];
    return (Array.isArray(raw) ? raw[0] : raw) || undefined;
  };
  const cursor = param('cursor');
  const transfersCursor = param('transfers');
  const settledCursor = param('settled');
  /** This page with one of its cursors changed, keeping the others. */
  const pageHref = (change: { cursor?: string | null; transfers?: string | null; settled?: string | null }) => {
    const next = new URLSearchParams();
    const c = change.cursor === undefined ? cursor : change.cursor;
    const t = change.transfers === undefined ? transfersCursor : change.transfers;
    const st = change.settled === undefined ? settledCursor : change.settled;
    if (c) next.set('cursor', c);
    if (t) next.set('transfers', t);
    if (st) next.set('settled', st);
    const qs = next.toString();
    return qs ? `/portfolio?${qs}` : '/portfolio';
  };
  const [held, trades, settled, submitted, sent, sendable] = await Promise.all([
    accountPositions(account.id),
    accountOrders(account.id, { cursor, limit: TRADES_PAGE }),
    accountSettlements(account.id, { cursor: settledCursor, limit: SETTLEMENTS_SHOWN }),
    listSubmissions({ accountId: account.id, limit: SUBMISSIONS_SHOWN }, readerOf(viewer)),
    accountTransfers(account.id, { cursor: transfersCursor, limit: TRANSFERS_PAGE }),
    // Only for the send form, which is gone while transfers are paused (issue #285).
    TRANSFERS_ENABLED ? sendableMicro(account) : null,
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
    <>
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
              <Link href="/">markets</Link>
            </Button>{' '}
            page to trade.
          </EmptyState>
        ) : (
          <PositionsTable positions={positions} showProblem />
        )}
      </section>

      {/* Limit orders waiting on a book (#219): shown only once the viewer has one. */}
      <div className="mt-10 empty:hidden">
        <OpenOrders naming="problem" hideWhenEmpty />
      </div>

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
          collateral that came back from the markets you created.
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
                            @ {m.marketLabel}, resolved {m.resolvedOutcome.toUpperCase()}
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
            {(settledCursor || settled.nextCursor) && (
              <nav aria-label="Pages of settlements" className="mt-3 flex justify-center gap-6 font-serif text-sm">
                {settledCursor && (
                  <Button asChild variant="quiet">
                    <Link href={pageHref({ settled: null })}>← latest</Link>
                  </Button>
                )}
                {settled.nextCursor && (
                  <Button asChild variant="quiet">
                    <Link href={pageHref({ settled: settled.nextCursor })} rel="next">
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
                  {trades.items.flatMap((t) => {
                    const sold = t.sharesMicro < 0n;
                    const size = sold ? -t.sharesMicro : t.sharesMicro;
                    const paid = sold ? -t.costMicro : t.costMicro;
                    const row = (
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
                    if (t.dailyBonusMicro === null) return [row];
                    // The daily trading bonus this fill earned (#223), as an entry of its own above it (newest first):
                    // also when a resting order of theirs was filled while they were away.
                    return [
                      <tr key={`${t.id}:bonus`} data-trade-bonus>
                        <Td className="text-muted">
                          {day(t.createdAt)} {clock(t.createdAt)}
                        </Td>
                        <Td className="w-full max-w-0 pl-4">
                          <span className="block truncate font-serif text-[15px] text-ink">Daily trading bonus</span>
                          <span className="block truncate text-muted">
                            for the fill below · a grant, not trading profit
                          </span>
                        </Td>
                        <Td numeric className="pl-6" />
                        <Td numeric className="pl-6" />
                        <Td numeric className="pl-6 text-up">
                          {signedMoney(t.dailyBonusMicro)}
                        </Td>
                      </tr>,
                      row,
                    ];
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
          {TRANSFERS_ENABLED
            ? ' Find a trader by handle or name to send them some (or use the form on their profile).'
            : ' Transfers are paused for now: you can’t send money to another trader.'}
        </p>
        {sendable !== null ? (
          <SendMoney self={account.handle} sendableMicro={sendable.toString()} className="mt-3 mb-4 max-w-sm" />
        ) : (
          <div className="mb-4" />
        )}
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
    </>
  );
}
