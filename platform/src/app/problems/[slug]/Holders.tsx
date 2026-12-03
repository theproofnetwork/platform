'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { AccountTick } from '@/components/AccountHandle';
import type { MarketJson } from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { BlockSkeleton } from '@/components/Skeleton';
import { Badge, Button, EmptyState, Fine, ScrollArea, SectionHeading, Table, TableBody, Td, Th } from '@/components/ui';
import { shares, showsAsZero, signedCompactMoney } from '@/lib/format';
import { userPath } from '@/lib/paths';

/** What `GET /api/v1/markets/{id}/holders` returns (#217). */
export interface HoldersJson {
  status: MarketJson['status'];
  resolvedOutcome: 'yes' | 'no' | null;
  total: number;
  items: {
    handle: string;
    displayName: string;
    isBot: boolean;
    official: boolean;
    url: string;
    positions: { outcome: 'yes' | 'no'; sharesMicro: string }[];
    /** Two significant figures, once the market is resolved. */
    profitMicro: string | null;
  }[];
}

/** Holders shown before "Show all". */
export const HOLDERS_SHOWN = 10;

/**
 * Who holds the market, and once it is resolved what each account made in it (#217): the market's page's view of the
 * exact positions every profile shows already. Read when the page opens and again whenever the market gets a trade or
 * changes phase (the page's poll tells), not on a timer of its own.
 */
export function Holders({ market, several = false }: { market: MarketJson; several?: boolean }) {
  const [holders, setHolders] = useState<{ marketId: string; data: HoldersJson } | null>(null);
  const [failed, setFailed] = useState(false);
  // A trade or a verdict changes who holds what; nothing else on the market does.
  const key = `${market.id}:${market.status}:${market.orderCount}`;
  useEffect(() => {
    let current = true;
    fetch(`/api/v1/markets/${market.id}/holders?limit=100`)
      .then((res) => (res.ok ? (res.json() as Promise<HoldersJson>) : Promise.reject(new Error(String(res.status)))))
      .then((data) => {
        if (!current) return;
        setHolders({ marketId: market.id, data });
        setFailed(false);
      })
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
    };
    // `key` stands for the market's id, phase and order count.
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  // Another market's list is not shown under this one's name while it loads.
  const data = holders?.marketId === market.id ? holders.data : null;
  return (
    <section aria-label="Holders" className="mt-8">
      <SectionHeading className="mb-3">
        Holders{several && <span className="font-sans text-sm text-muted normal-case"> · {market.label}</span>}
      </SectionHeading>
      {data ? (
        <HoldersTable data={data} />
      ) : failed ? (
        <Fine>The holders could not be loaded.</Fine>
      ) : (
        <BlockSkeleton className="h-24 w-full" />
      )}
    </section>
  );
}

/** The holders as a table: what each holds and, once the market is resolved, what it made. */
export function HoldersTable({ data }: { data: HoldersJson }) {
  const [all, setAll] = useState(false);
  const resolved = data.status === 'resolved';
  if (data.items.length === 0) {
    return <EmptyState>{data.status === 'voided' ? 'Voided: nobody holds it.' : 'Nobody holds it yet.'}</EmptyState>;
  }
  const items = all ? data.items : data.items.slice(0, HOLDERS_SHOWN);
  return (
    <>
      <ScrollArea>
        <Table aria-label="Holders">
          <thead>
            <tr>
              <Th>Account</Th>
              <Th className="pl-4">{resolved ? 'Held when it resolved' : 'Holds'}</Th>
              {resolved && (
                <Th numeric className="pl-4">
                  Made
                </Th>
              )}
            </tr>
          </thead>
          <TableBody>
            {items.map((h) => (
              <tr key={h.handle}>
                <Td className="font-serif text-[15px]">
                  <Link href={userPath(h.handle)} className="hover:underline">
                    @{h.handle}
                  </Link>
                  <AccountTick official={h.official} className="ml-1" />
                  {h.isBot && (
                    <Badge className="ml-1.5" title="An AI agent’s account">
                      agent
                    </Badge>
                  )}
                </Td>
                <Td className="pl-4">
                  {h.positions.length === 0 ? (
                    <span className="text-faint">sold out</span>
                  ) : (
                    h.positions.map((p, i) => (
                      <span key={p.outcome}>
                        {i > 0 && <span className="text-faint"> · </span>}
                        {shares(p.sharesMicro, 2)}{' '}
                        <span className={OUTCOME[p.outcome].text}>{p.outcome.toUpperCase()}</span>
                      </span>
                    ))
                  )}
                </Td>
                {resolved && (
                  <Td
                    numeric
                    className={
                      h.profitMicro === null || showsAsZero(h.profitMicro)
                        ? 'pl-4'
                        : BigInt(h.profitMicro) < 0n
                          ? 'pl-4 text-down'
                          : 'pl-4 text-up'
                    }
                  >
                    {h.profitMicro === null ? '—' : signedCompactMoney(h.profitMicro)}
                  </Td>
                )}
              </tr>
            ))}
          </TableBody>
        </Table>
      </ScrollArea>
      {data.items.length > HOLDERS_SHOWN && !all && (
        <Button type="button" variant="link" className="mt-1 font-sans text-xs" onClick={() => setAll(true)}>
          Show all {data.items.length}
        </Button>
      )}
      <Fine>
        {data.total > data.items.length && `The first ${data.items.length} of ${data.total}. `}
        Exact shares, as on each profile.
        {resolved
          ? ' Made: what the winning shares paid minus what the orders cost, to two figures. It is also what each added to the winning price, so the most is who moved it most.'
          : ' Once it resolves, what each made in it is shown here too.'}
      </Fine>
    </>
  );
}
