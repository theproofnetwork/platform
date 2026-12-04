'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { AccountTick } from '@/components/AccountHandle';
import type { MarketJson } from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { BlockSkeleton } from '@/components/Skeleton';
import { Badge, Button, EmptyState, Fine, ScrollArea, Table, TableBody, Td, Th } from '@/components/ui';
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

type Holder = HoldersJson['items'][number];

/** Holders shown in each column to begin with, and how many more each press of "Load more" adds. */
export const HOLDERS_SHOWN = 10;

/**
 * Who holds the market, and once it is resolved what each account made in it (#217): the market's page's view of the
 * exact positions every profile shows already. The "Holders" tab beside Discussion and Activity. Read when the page
 * opens and again whenever the market gets a trade or changes phase (the page's poll tells), not on a timer of its
 * own.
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
    <div>
      {several && <p className="mb-3 font-sans text-sm text-muted">{market.label}</p>}
      {data ? (
        <HoldersTable data={data} />
      ) : failed ? (
        <Fine>The holders could not be loaded.</Fine>
      ) : (
        <BlockSkeleton className="h-24 w-full" />
      )}
    </div>
  );
}

/** What `holder` holds of `outcome`, in shares (micro), 0 when none. */
const heldOf = (holder: Holder, outcome: 'yes' | 'no'): bigint =>
  BigInt(holder.positions.find((p) => p.outcome === outcome)?.sharesMicro ?? '0');

/** Those who hold `outcome`, the biggest position first (the same size: by name, so the order is the same on every poll). */
function biggest(items: Holder[], outcome: 'yes' | 'no'): { holder: Holder; sharesMicro: bigint }[] {
  return items
    .map((holder) => ({ holder, sharesMicro: heldOf(holder, outcome) }))
    .filter((r) => r.sharesMicro > 0n)
    .sort((a, b) =>
      a.sharesMicro === b.sharesMicro
        ? a.holder.handle.localeCompare(b.holder.handle)
        : a.sharesMicro > b.sharesMicro
          ? -1
          : 1,
    );
}

/** An account's name on the list: a link to its profile, its tick when it is the platform's, a badge for an agent. */
function Who({ holder }: { holder: Holder }) {
  return (
    <>
      <Link href={userPath(holder.handle)} className="hover:underline">
        @{holder.handle}
      </Link>
      <AccountTick official={holder.official} className="ml-1" />
      {holder.isBot && (
        <Badge className="ml-1.5" title="An AI agent’s account">
          agent
        </Badge>
      )}
    </>
  );
}

/** What an account made: the sign and the colour of a gain or a loss. */
function madeClass(profitMicro: string | null): string {
  if (profitMicro === null || showsAsZero(profitMicro)) return 'pl-4';
  return BigInt(profitMicro) < 0n ? 'pl-4 text-down' : 'pl-4 text-up';
}

/**
 * The holders in two columns, YES and NO, the biggest position first in each (an account with both is in both): what
 * each holds and, once the market is resolved, what it made. The first ten of each are shown, ten more at each press of
 * "Load more". Those who sold out before it resolved are listed under them with what they made.
 */
export function HoldersTable({ data }: { data: HoldersJson }) {
  const [shown, setShown] = useState(HOLDERS_SHOWN);
  const resolved = data.status === 'resolved';
  if (data.items.length === 0) {
    return <EmptyState>{data.status === 'voided' ? 'Voided: nobody holds it.' : 'Nobody holds it yet.'}</EmptyState>;
  }
  const columns = (['yes', 'no'] as const).map((outcome) => ({ outcome, rows: biggest(data.items, outcome) }));
  const soldOut = data.items.filter((h) => h.positions.length === 0);
  const more = columns.some((c) => c.rows.length > shown);
  return (
    <>
      <div className="grid gap-x-8 gap-y-6 sm:grid-cols-2">
        {columns.map(({ outcome, rows }) => (
          <section key={outcome} aria-label={`Holders of ${outcome.toUpperCase()}`}>
            <h3 className="mb-1 font-sans text-sm font-semibold">
              <span className={OUTCOME[outcome].text}>{outcome.toUpperCase()}</span>
              {rows.length === 0 && <span className="font-normal text-muted"> · none</span>}
            </h3>
            {rows.length > 0 && (
              <ScrollArea>
                <Table aria-label={`Holders of ${outcome.toUpperCase()}`}>
                  <thead>
                    <tr>
                      <Th>Account</Th>
                      <Th numeric className="pl-4">
                        {resolved ? 'Held at the end' : 'Shares'}
                      </Th>
                      {resolved && (
                        <Th numeric className="pl-4">
                          Made
                        </Th>
                      )}
                    </tr>
                  </thead>
                  <TableBody>
                    {rows.slice(0, shown).map(({ holder, sharesMicro }) => (
                      <tr key={holder.handle}>
                        <Td className="font-serif text-[15px]">
                          <Who holder={holder} />
                        </Td>
                        <Td numeric className="pl-4">
                          {shares(sharesMicro.toString(), 2)}
                        </Td>
                        {resolved && (
                          <Td numeric className={madeClass(holder.profitMicro)}>
                            {holder.profitMicro === null ? '—' : signedCompactMoney(holder.profitMicro)}
                          </Td>
                        )}
                      </tr>
                    ))}
                  </TableBody>
                </Table>
              </ScrollArea>
            )}
          </section>
        ))}
      </div>
      {more && (
        <Button
          type="button"
          variant="link"
          className="mt-1 font-sans text-xs"
          onClick={() => setShown((n) => n + HOLDERS_SHOWN)}
        >
          Load more
        </Button>
      )}
      {resolved && soldOut.length > 0 && (
        <Fine className="mt-3">
          Sold out before it resolved:{' '}
          {soldOut.map((h, i) => (
            <span key={h.handle}>
              {i > 0 && ', '}
              <Link href={userPath(h.handle)} className="hover:underline">
                @{h.handle}
              </Link>{' '}
              <span className={madeClass(h.profitMicro).replace('pl-4', '').trim()}>
                {h.profitMicro === null ? '—' : signedCompactMoney(h.profitMicro)}
              </span>
            </span>
          ))}
          .
        </Fine>
      )}
      <Fine>
        {data.total > data.items.length && `The first ${data.items.length} of ${data.total} holders. `}
        Exact shares, as on each profile.
        {resolved
          ? ' Made: what the winning shares paid minus what the orders cost, to two figures. It is also what each added to the winning price, so the most is who moved it most.'
          : ' Once it resolves, what each made in it is shown here too.'}
      </Fine>
    </>
  );
}
