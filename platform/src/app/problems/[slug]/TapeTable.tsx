'use client';

import Link from 'next/link';
import { yesOf, type FillJson } from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { Badge, EmptyState, Table, TableBody, TableCaption, Td, Th } from '@/components/ui';
import { ago, clock, CURRENCY, day, money, pct, shares } from '@/lib/format';
import { tradePath } from '@/lib/paths';

/** A fill, and the label of its market when the table mixes several ("by 27 Nov 2027"). */
export type TapeFill = FillJson & { market?: string };

/**
 * Ported from acceptodds. The market's last fills as a booktabs table, newest
 * first. A sell is a fill with negative shares; it is shown as a sell of their size.
 * `absolute` shows each fill's UTC date and time instead of how long ago it was.
 * The time links to the fill's own page (`/trades/<id>`), its permalink.
 * Fills that name their market (a problem's tape with no market picked) get a
 * Market column.
 */
export function TapeTable({
  fills,
  n,
  caption,
  absolute = false,
  short = false,
  colorOf,
  highlight,
  onHover,
}: {
  fills: TapeFill[];
  n: number;
  /** The caption's text after "Table n."; `null` shows no caption (the problem page's Trades tab, #158). */
  caption?: React.ReactNode | null;
  absolute?: boolean;
  /** With `absolute`, the time as "18.11 14:02" (issue #77's Trades tab), which fits a phone. */
  short?: boolean;
  /** Rows shaded as the market picked or hovered elsewhere on the page (issue #77). */
  highlight?: (market: string | undefined) => boolean;
  /** Told which market's row the pointer is over (`undefined` when it leaves). */
  onHover?: (market: string | undefined) => void;
  /** A dot of the market's colour before its label (issue #77). */
  colorOf?: (market: string) => string | undefined;
}) {
  const dot = (market: string | undefined) => {
    const c = market && colorOf?.(market);
    return c ? (
      <span aria-hidden="true" className="mr-1.5 inline-block size-2 rounded-full" style={{ background: c }} />
    ) : null;
  };
  if (fills.length === 0) return <EmptyState>No trades yet.</EmptyState>;
  const mixed = fills.some((f) => f.market !== undefined);
  return (
    <Table aria-label={caption === null ? 'Trades, newest first' : undefined}>
      {caption !== null && (
        <TableCaption>
          <b>Table {n}.</b>{' '}
          {caption ?? (
            <>
              The last {fills.length} {fills.length === 1 ? 'fill' : 'fills'}, newest first.
            </>
          )}{' '}
          {CURRENCY} is what the fill cost, or paid for a sell. Price is the YES price, before and after, whichever
          outcome was traded.
        </TableCaption>
      )}
      <thead>
        <tr>
          <Th>{absolute ? 'Time (UTC)' : 'Ago'}</Th>
          {mixed && <Th className="max-sm:hidden">Market</Th>}
          <Th>Side</Th>
          <Th numeric>Shares</Th>
          <Th className="max-sm:hidden">Outcome</Th>
          <Th numeric>{CURRENCY}</Th>
          <Th numeric title="The YES price, before and after the trade">
            <span className="max-sm:hidden">YES price</span>
            <span className="sm:hidden">YES</span>
          </Th>
        </tr>
      </thead>
      <TableBody>
        {fills.map((o) => {
          const sell = o.sharesMicro.startsWith('-');
          return (
            <tr
              key={o.id}
              data-highlighted={highlight?.(o.market) || undefined}
              className={highlight?.(o.market) ? 'bg-highlight' : undefined}
              onPointerEnter={onHover && (() => onHover(o.market))}
              onPointerLeave={onHover && (() => onHover(undefined))}
            >
              <Td className="text-subtle">
                {/* "12s" on the server is "14s" in the browser: the text is the link's, so the link says so. */}
                <Link
                  href={tradePath(o.id)}
                  className="hover:underline"
                  title="This trade’s own page"
                  suppressHydrationWarning
                >
                  {absolute && short ? (
                    <>
                      {/* Day over time on phones, for the width. */}
                      {shortStamp(o.createdAt).split(' ')[0]}
                      <br className="sm:hidden" /> {clock(o.createdAt)}
                    </>
                  ) : absolute ? (
                    <>
                      {/* Date over time on phones: on one line the table was wider than a 390 px screen. */}
                      {day(o.createdAt)}
                      <br className="sm:hidden" /> {clock(o.createdAt)}
                    </>
                  ) : (
                    ago(o.createdAt)
                  )}
                </Link>
              </Td>
              {mixed && (
                <Td className="whitespace-nowrap text-subtle max-sm:hidden">
                  {dot(o.market)}
                  {o.market}
                </Td>
              )}
              <Td className={`whitespace-nowrap ${sell ? 'text-down' : 'text-up'}`}>
                {sell ? 'sell' : 'buy'}
                {o.agent && (
                  <Badge className="ml-1.5" title="Sent by an AI agent">
                    agent
                  </Badge>
                )}
                {/* On phones the outcome joins the side, for the width. */}
                <span className={`sm:hidden ${OUTCOME[o.outcome].text}`}> {o.outcome.toUpperCase()}</span>
                {/* And the market, under them. */}
                {mixed && (
                  <span className="block text-xs text-subtle sm:hidden">
                    {dot(o.market)}
                    {o.market}
                  </span>
                )}
              </Td>
              <Td numeric>{shares(sell ? o.sharesMicro.slice(1) : o.sharesMicro, 2)}</Td>
              <Td className={`max-sm:hidden ${OUTCOME[o.outcome].text}`}>{o.outcome.toUpperCase()}</Td>
              <Td numeric>{money(sell ? -BigInt(o.costMicro) : BigInt(o.costMicro))}</Td>
              <Td numeric className="whitespace-nowrap">
                {/* The YES price whichever outcome was traded (#384); the one before is left out on phones, for the width. */}
                <span className="text-muted max-sm:hidden">{pct(yesOf(o, false), true)} →</span>{' '}
                {pct(yesOf(o, true), true)}
              </Td>
            </tr>
          );
        })}
      </TableBody>
    </Table>
  );
}

/** "18.11 14:02", UTC. */
function shortStamp(iso: string): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(d.getUTCDate())}.${two(d.getUTCMonth() + 1)} ${clock(iso)}`;
}
