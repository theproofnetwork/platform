'use client';

import Link from 'next/link';
import type { FillJson } from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { EmptyState, Table, TableBody, TableCaption, Td, Th } from '@/components/ui';
import { ago, clock, day, pct, shares } from '@/lib/format';
import { tradePath } from '@/lib/paths';

/**
 * Ported from acceptodds. The market's last fills as a booktabs table, newest
 * first. A sell is a fill with negative shares; it is shown as a sell of their size.
 * `absolute` shows each fill's UTC date and time instead of how long ago it was.
 * The time links to the fill's own page (`/trades/<id>`), its permalink.
 */
export function TapeTable({
  fills,
  n,
  caption,
  absolute = false,
}: {
  fills: FillJson[];
  n: number;
  caption?: React.ReactNode;
  absolute?: boolean;
}) {
  if (fills.length === 0) return <EmptyState>No trades yet.</EmptyState>;
  return (
    <Table>
      <TableCaption>
        <b>Table {n}.</b>{' '}
        {caption ?? (
          <>
            The last {fills.length} {fills.length === 1 ? 'fill' : 'fills'}, newest first.
          </>
        )}{' '}
        Price is the traded outcome&apos;s, before and after.
      </TableCaption>
      <thead>
        <tr>
          <Th>{absolute ? 'Time (UTC)' : 'Ago'}</Th>
          <Th>Side</Th>
          <Th numeric>Shares</Th>
          <Th>Outcome</Th>
          <Th numeric>Price</Th>
        </tr>
      </thead>
      <TableBody>
        {fills.map((o) => {
          const sell = o.sharesMicro.startsWith('-');
          return (
            <tr key={o.id}>
              <Td className="text-subtle">
                {/* "12s" on the server is "14s" in the browser: the text is the link's, so the link says so. */}
                <Link
                  href={tradePath(o.id)}
                  className="hover:underline"
                  title="This trade’s own page"
                  suppressHydrationWarning
                >
                  {absolute ? `${day(o.createdAt)} ${clock(o.createdAt)}` : ago(o.createdAt)}
                </Link>
              </Td>
              <Td className={sell ? 'text-down' : 'text-up'}>{sell ? 'sell' : 'buy'}</Td>
              <Td numeric>{shares(sell ? o.sharesMicro.slice(1) : o.sharesMicro, 2)}</Td>
              <Td className={OUTCOME[o.outcome].text}>{o.outcome.toUpperCase()}</Td>
              <Td numeric>
                <span className="text-muted">{pct(o.priceBefore, true)} →</span> {pct(o.priceAfter, true)}
              </Td>
            </tr>
          );
        })}
      </TableBody>
    </Table>
  );
}
