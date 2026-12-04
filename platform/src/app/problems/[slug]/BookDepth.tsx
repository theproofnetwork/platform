'use client';

import { useEffect, useMemo, useState } from 'react';
import { cn, SectionHeading } from '@/components/ui';
import type { OutcomeLabel } from '@/components/market-types';
import {
  cumulative,
  cumulativeBar,
  depthRows,
  levelRangeLabel,
  mirrorDepth,
  nearest,
  spreadPct,
  type CumulativeRow,
} from '@/lib/book-depth';
import { fetchBook, makerInfo, type BookView, type MakerStateJson } from '@/lib/book-view';
import type { MakerStateInfo } from '@/lib/maker-state';
import { pct, shares } from '@/lib/format';
import { listen, say, ticketOutcome } from '@/lib/ticket-link';
import { MakerState } from './MakerState';

/** Levels shown on each side of the price. */
const NEAR = 5;

/**
 * The order book of a market with a book (issue #219), read from `GET /markets/{id}/book` and read again with the
 * page's own refresh: `tick` is whatever changes when the page reads the market again. Nothing is drawn for a market
 * that has no book. It follows the outcome the trade ticket is on, and a click on a price goes to the ticket.
 */
export function BookDepth({
  market,
  tick,
}: {
  market: { id: string; outcomes: { label: string; price: number }[]; makerState?: MakerStateJson };
  tick: unknown;
}) {
  const [view, setView] = useState<BookView | null>(null);
  const [failed, setFailed] = useState(false);
  const [outcome, setOutcome] = useState<OutcomeLabel>(() => ticketOutcome(market.id));

  useEffect(() => {
    return listen(market.id, (m) => {
      if (m.kind === 'outcome') setOutcome(m.outcome);
    });
  }, [market.id]);

  useEffect(() => {
    const abort = new AbortController();
    fetchBook(market.id, abort.signal)
      .then((v) => {
        setView(v);
        setFailed(false);
      })
      // A failed read keeps the last book; the page's next refresh tries again.
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => abort.abort();
  }, [market.id, tick]);

  if (view && !view.hasBook) return null;
  return (
    <BookDepthView
      view={view}
      failed={failed}
      maker={makerInfo(market.makerState)}
      price={market.outcomes.find((o) => o.label === 'yes')?.price}
      outcome={outcome}
      onOutcome={setOutcome}
      onPick={(side, level) => say({ kind: 'pick', marketId: market.id, outcome, side, level })}
    />
  );
}

/**
 * A standard order book: asks above in red, one line for the spread and the last price, bids below in green; columns
 * Price, Shares and Total (what is offered from the price out to that row). The bar behind a row is that total against
 * the largest; its lighter part is the market maker's. A dot marks a level where the viewer has an order. Yes and No
 * show the same book, the No side mirrored (price 100 - p, asks and bids swapped). Read only and anonymous: only sums
 * by level, and "yours" for the viewer's own orders. Apart from the fetch so that every state can be drawn from data.
 */
export function BookDepthView({
  view,
  failed,
  maker,
  price,
  outcome = 'yes',
  onOutcome,
  onPick,
}: {
  view: BookView | null;
  failed: boolean;
  maker: MakerStateInfo;
  /** The YES price now, 0 to 1. */
  price?: number;
  outcome?: OutcomeLabel;
  onOutcome?: (outcome: OutcomeLabel) => void;
  /** A click on a row's price: the side of the order that meets it, and the level in the shown outcome's price. */
  onPick?: (side: 'buy' | 'sell', level: number) => void;
}) {
  const { asks, bids, spread } = useMemo(() => {
    const all = view ? depthRows(outcome === 'yes' ? view.depth : mirrorDepth(view.depth)) : { asks: [], bids: [] };
    const drawn = nearest(all, NEAR);
    return { asks: cumulative(drawn.asks), bids: cumulative(drawn.bids), spread: spreadPct(all) };
  }, [view, outcome]);
  const max = [...asks, ...bids].reduce((m, r) => (r.totalMicro > m ? r.totalMicro : m), 0n);
  const last = price === undefined ? null : outcome === 'yes' ? price : 1 - price;

  return (
    <section className="mt-8" aria-label="The book">
      <div className="flex items-center justify-between gap-3">
        <SectionHeading>Book</SectionHeading>
        <div className="inline-flex border border-rule text-xs" role="group" aria-label="Show the book as">
          {(['yes', 'no'] as const).map((o) => (
            <button
              key={o}
              type="button"
              aria-pressed={outcome === o}
              onClick={() => onOutcome?.(o)}
              className={cn(
                'min-h-7 px-3 max-sm:min-h-9',
                outcome === o ? 'bg-ink text-bg' : 'text-muted hover:text-ink',
              )}
            >
              {o === 'yes' ? 'Yes' : 'No'}
            </button>
          ))}
        </div>
      </div>
      {view && <MakerState state={maker} className="mt-1" />}
      {failed && !view && <p className="mt-2 text-muted">The book could not be read. It tries again.</p>}
      {!view && !failed && <p className="mt-2 text-muted">Reading the book…</p>}
      {view && (
        <div
          className="mt-2 max-w-md text-xs tabular-nums"
          role="table"
          aria-label={`${outcome === 'yes' ? 'Yes' : 'No'} book`}
        >
          <div role="row" className="grid grid-cols-3 px-2 py-1 text-[11px] text-muted uppercase">
            <span role="columnheader">Price</span>
            <span role="columnheader" className="text-right">
              Shares
            </span>
            <span role="columnheader" className="text-right">
              Total
            </span>
          </div>
          {[...asks].reverse().map((r) => (
            <Row key={r.row.key} r={r} max={max} tone="ask" outcome={outcome} onPick={onPick} />
          ))}
          <div
            role="row"
            aria-label="Spread and last price"
            className="flex h-[22px] items-center justify-between border-y border-rule bg-highlight px-2 text-muted"
          >
            <span>Spread {spread === null ? '–' : `${spread.toFixed(1)}%`}</span>
            <span>Last {last === null ? '–' : pct(last, true)}</span>
          </div>
          {bids.map((r) => (
            <Row key={r.row.key} r={r} max={max} tone="bid" outcome={outcome} onPick={onPick} />
          ))}
          {asks.length === 0 && bids.length === 0 && (
            <p className="px-2 py-2 text-muted italic">Nothing is offered right now.</p>
          )}
        </div>
      )}
      {view && <Legend />}
    </section>
  );
}

/** The colours of a bar’s parts, one place for the bar and the legend. Dropping a part is deleting its line here. */
const PART = {
  maker: { label: 'Market maker', swatch: 'bg-ink opacity-20' },
  yours: { label: 'You', swatch: 'bg-accent' },
} as const;

function Legend() {
  return (
    <p className="mt-1.5 flex flex-wrap gap-x-4 px-2 text-xs text-muted">
      {Object.values(PART).map((p) => (
        <span key={p.label} className="inline-flex items-center gap-1.5">
          <span aria-hidden className={cn('size-2.5', p.swatch)} />
          {p.label}
        </span>
      ))}
    </p>
  );
}

function Row({
  r,
  max,
  tone,
  outcome,
  onPick,
}: {
  r: CumulativeRow;
  max: bigint;
  tone: 'ask' | 'bid';
  outcome: OutcomeLabel;
  onPick?: (side: 'buy' | 'sell', level: number) => void;
}) {
  const { row } = r;
  const bar = cumulativeBar(r, max);
  const maker = row.makerTakenMicro + row.makerOpenMicro;
  const label = levelRangeLabel(row.from, row.to);
  const tip = `Market maker ${shares(maker, 1)} · Others ${shares(row.othersMicro, 1)} · Yours ${shares(row.yoursMicro, 1)}`;
  const color = tone === 'ask' ? 'text-down' : 'text-up';
  // A part of the bar as a share of the bar.
  const of = (part: number) => (bar.width > 0 ? (part / bar.width) * 100 : 0);
  const tint = tone === 'ask' ? 'bg-down' : 'bg-up';
  // The price a click takes: for a band, the end nearest the price.
  const level = tone === 'ask' ? row.from : row.to;
  return (
    <div role="row" title={tip} className="relative grid h-[22px] grid-cols-3 items-center px-2">
      <span aria-hidden className="absolute inset-y-px right-0 left-0 flex">
        <span className="flex h-full" style={{ width: `${Math.min(100, bar.width)}%` }}>
          <span className={cn('h-full', PART.maker.swatch)} style={{ width: `${of(bar.maker)}%` }} />
          <span className={cn('h-full flex-1 opacity-30', tint)} />
          <span className={cn('h-full', PART.yours.swatch)} style={{ width: `${of(bar.yours)}%` }} />
        </span>
      </span>
      <span role="cell" className="relative flex items-center gap-1">
        {onPick ? (
          <button
            type="button"
            className={cn('cursor-pointer hover:underline max-sm:min-h-[22px]', color)}
            onClick={() => onPick(tone === 'ask' ? 'buy' : 'sell', level)}
            aria-label={`${tone === 'ask' ? 'Buy' : 'Sell'} ${outcome.toUpperCase()} at ${levelRangeLabel(level, level)}`}
          >
            {label}
          </button>
        ) : (
          <span className={color}>{label}</span>
        )}
      </span>
      <span role="cell" className="relative text-right" aria-label={tip}>
        {shares(maker + row.othersMicro + row.yoursMicro, 1)}
      </span>
      <span role="cell" className="relative text-right">
        {shares(r.totalMicro, 1)}
      </span>
    </div>
  );
}
