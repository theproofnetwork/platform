'use client';

import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { AccountTick } from '@/components/AccountHandle';
import type { MarketJson } from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { BlockSkeleton } from '@/components/Skeleton';
import {
  Badge,
  Button,
  EmptyState,
  Fine,
  ScrollArea,
  SegmentedControl,
  Table,
  TableBody,
  Td,
  Th,
} from '@/components/ui';
import { forecastLabel } from '@/lib/forecast';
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
type Side = 'yes' | 'no';
type HolderFilter = 'all' | Side;
type HolderSort = { by: 'total' | Side; direction: 'ascending' | 'descending' };

const holderRequest = (market: MarketJson) => `${market.id}:${market.status}:${market.orderCount}`;

async function fetchHolders(id: string, signal?: AbortSignal): Promise<HoldersJson> {
  const response = await fetch(`/api/v1/markets/${id}/holders?limit=100`, { signal });
  if (!response.ok) throw new Error(`Could not load holders (${response.status})`);
  return response.json() as Promise<HoldersJson>;
}

/** Holders shown in each column to begin with, and how many more each press of "Load more" adds. */
export const HOLDERS_SHOWN = 10;

/**
 * Who holds the market, and once it is resolved what each account made in it (#217): the market's page's view of the
 * exact positions every profile shows already. The tab reads when it mounts and again whenever the market
 * gets a trade or changes phase (the page's poll tells).
 */
export function Holders({ market, several = false }: { market: MarketJson; several?: boolean }) {
  const [holders, setHolders] = useState<{ marketId: string; data: HoldersJson } | null>(null);
  const [failed, setFailed] = useState(false);
  // A trade or a verdict changes who holds what; nothing else on the market does.
  const key = holderRequest(market);
  useEffect(() => {
    let current = true;
    fetchHolders(market.id)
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

/** The pro layout shows one row per account and market, using the same public positions as the default tab. */
export function ProblemHolders({
  markets,
  picked,
  colorOf,
  focusId,
  onHover,
  onClear,
}: {
  markets: MarketJson[];
  picked: MarketJson | null;
  colorOf: (id: string) => string;
  focusId: string | null;
  onHover: (id: string | null) => void;
  onClear: () => void;
}) {
  const visible = picked ? [picked] : markets;
  const request = visible.map(holderRequest).join(',');
  const scope = picked?.id ?? 'all';
  const [filter, setFilter] = useState<HolderFilter>('all');
  const [sort, setSort] = useState<HolderSort>({ by: 'total', direction: 'descending' });
  const [results, setResults] = useState<{
    scope: string;
    markets: Map<string, HoldersJson>;
    failed: boolean;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const ids = request
      .split(',')
      .filter(Boolean)
      .map((key) => key.split(':')[0]);
    void Promise.allSettled(ids.map((id) => fetchHolders(id, controller.signal))).then((responses) => {
      if (controller.signal.aborted) return;
      const data = new Map<string, HoldersJson>();
      responses.forEach((result, index) => {
        if (result.status === 'fulfilled') data.set(ids[index], result.value);
      });
      setResults({ scope, markets: data, failed: data.size < ids.length });
    });
    return () => controller.abort();
  }, [request, scope]);

  const options = markets.map((market) => ({
    id: market.id,
    label: markets.some((other) => other.id !== market.id && other.label === market.label)
      ? `${market.label} · ${forecastLabel(market, markets)}`
      : market.label,
  }));
  const current = results?.scope === scope ? results : null;
  return (
    <>
      <div className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2">
        {picked && markets.length > 1 && (
          <p className="flex items-center gap-2 font-sans text-[13px] text-muted">
            <MarketDot color={colorOf(picked.id)} />
            Holders {options.find((market) => market.id === picked.id)?.label ?? picked.label}
            <Button type="button" variant="link" onClick={onClear}>
              show all
            </Button>
          </p>
        )}
        <SegmentedControl
          aria-label="Filter holders by outcome"
          className="ml-auto w-fit"
          value={filter}
          onValueChange={setFilter}
          options={[
            { value: 'all', label: 'All', selectedClassName: 'px-2.5' },
            { value: 'yes', label: 'YES', selectedClassName: 'px-2.5' },
            { value: 'no', label: 'NO', selectedClassName: 'px-2.5' },
          ]}
        />
      </div>
      {current ? (
        <>
          {current.failed && <Fine className="shrink-0">Some market holders could not be loaded.</Fine>}
          {(current.markets.size > 0 || !current.failed) && (
            <MarketHoldersTable
              key={`${scope}:${filter}`}
              filter={filter}
              sort={sort}
              onSort={setSort}
              markets={options.flatMap((market) => {
                const data = current.markets.get(market.id);
                return data ? [{ ...market, data }] : [];
              })}
              colorOf={colorOf}
              focusId={focusId}
              onHover={onHover}
            />
          )}
        </>
      ) : (
        <BlockSkeleton className="h-24 w-full" />
      )}
    </>
  );
}

function MarketDot({ color }: { color?: string }) {
  return (
    color && (
      <span aria-hidden="true" className="inline-block size-2 shrink-0 rounded-full" style={{ background: color }} />
    )
  );
}

export function MarketHoldersTable({
  markets,
  filter,
  sort,
  onSort,
  colorOf,
  focusId,
  onHover,
}: {
  markets: { id: string; label: string; data: HoldersJson }[];
  filter: HolderFilter;
  sort: HolderSort;
  onSort: (sort: HolderSort) => void;
  colorOf?: (id: string) => string;
  focusId?: string | null;
  onHover?: (id: string | null) => void;
}) {
  const [shown, setShown] = useState(30);
  const rows = markets.flatMap((market) =>
    market.data.items.map((holder) => {
      const yes = heldOf(holder, 'yes');
      const no = heldOf(holder, 'no');
      return { market, holder, yes, no, total: yes + no };
    }),
  );
  if (rows.length === 0) {
    const voided = markets.length === 1 && markets[0].data.status === 'voided';
    return <EmptyState>{voided ? 'Voided: nobody holds it.' : 'Nobody holds it yet.'}</EmptyState>;
  }
  const visible = filter === 'all' ? rows : rows.filter((row) => row[filter] > 0n);
  visible.sort((a, b) => {
    const x = a[sort.by];
    const y = b[sort.by];
    if (x === y) return a.holder.handle.localeCompare(b.holder.handle);
    const order = x < y ? -1 : 1;
    return sort.direction === 'ascending' ? order : -order;
  });
  const hasResults = markets.some((market) => market.data.status === 'resolved');
  const total = markets.reduce((count, market) => count + market.data.total, 0);
  return (
    <>
      <ScrollArea
        axis="y"
        className={visible.length > 0 ? 'flex min-h-0 flex-1 flex-col' : undefined}
        scrollClassName="min-h-0 flex-1 overflow-x-auto"
      >
        <Table aria-label="Market holders">
          <thead className="sticky top-0 z-10 bg-bg">
            <tr>
              <Th>Account</Th>
              <Th className="max-sm:hidden">Market</Th>
              {(['yes', 'no'] as const).map((side) => {
                const order = sort.by === side ? sort.direction : undefined;
                const Arrow = order === 'descending' ? ArrowDown : order === 'ascending' ? ArrowUp : ArrowUpDown;
                return (
                  <Th key={side} numeric aria-sort={order}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="text"
                      className={`inline-flex items-center gap-1 ${OUTCOME[side].text}`}
                      aria-label={`Sort by ${side.toUpperCase()} shares`}
                      onClick={() =>
                        onSort({ by: side, direction: order === 'descending' ? 'ascending' : 'descending' })
                      }
                    >
                      {side.toUpperCase()}
                      <Arrow aria-hidden="true" className="size-3" />
                    </Button>
                  </Th>
                );
              })}
              {hasResults && <Th numeric>Made</Th>}
            </tr>
          </thead>
          <TableBody>
            {visible.slice(0, shown).map(({ market, holder, yes, no }) => {
              const marketName = (
                <>
                  <MarketDot color={colorOf?.(market.id)} /> {market.label}
                </>
              );
              return (
                <tr
                  key={`${market.id}:${holder.handle}`}
                  className={focusId === market.id ? 'bg-highlight' : undefined}
                  onPointerEnter={onHover && (() => onHover(market.id))}
                  onPointerLeave={onHover && (() => onHover(null))}
                >
                  <Td className="font-serif text-[15px]">
                    <Who holder={holder} />
                    <span className="block font-sans text-xs text-subtle sm:hidden">{marketName}</span>
                  </Td>
                  <Td className="whitespace-nowrap text-subtle max-sm:hidden">{marketName}</Td>
                  <Td numeric>{yes > 0n ? shares(yes, 2) : '—'}</Td>
                  <Td numeric>{no > 0n ? shares(no, 2) : '—'}</Td>
                  {hasResults && (
                    <Td numeric className={madeClass(holder.profitMicro)}>
                      {holder.profitMicro === null ? '—' : signedCompactMoney(holder.profitMicro)}
                    </Td>
                  )}
                </tr>
              );
            })}
          </TableBody>
        </Table>
      </ScrollArea>
      {visible.length === 0 && filter !== 'all' && (
        <EmptyState>No holders of {filter.toUpperCase()} shares in this view.</EmptyState>
      )}
      {shown < visible.length && (
        <Button type="button" variant="link" className="mt-1 font-sans text-xs" onClick={() => setShown((n) => n + 30)}>
          Load more
        </Button>
      )}
      <Fine className="shrink-0">
        {total > rows.length && `The first ${rows.length} of ${total} entries were loaded. `}
        {hasResults
          ? 'Resolved markets show shares held at resolution and what each account made.'
          : 'Exact shares, as on each profile.'}
      </Fine>
    </>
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
