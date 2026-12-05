'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, cn, Dialog, DialogContent, DialogTitle, DialogTrigger, SectionHeading } from '@/components/ui';
import type { OutcomeLabel } from '@/components/market-types';
import {
  cumulative,
  barScale,
  levelBar,
  depthRows,
  levelRangeLabel,
  mirrorDepth,
  spreadPct,
  type CumulativeRow,
  type DepthRow,
  type DepthRows,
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
  inTab,
}: {
  market: { id: string; outcomes: { label: string; price: number }[]; makerState?: MakerStateJson };
  tick: unknown;
  inTab?: boolean;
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
      inTab={inTab}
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
 * the largest; only the viewer's own orders have a colour of their own, and the legend says so only then. Yes and No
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
  inTab = false,
}: {
  view: BookView | null;
  failed: boolean;
  inTab?: boolean;
  maker: MakerStateInfo;
  /** The YES price now, 0 to 1. */
  price?: number;
  outcome?: OutcomeLabel;
  onOutcome?: (outcome: OutcomeLabel) => void;
  /** A click on a row's price: the side of the order that meets it, and the level in the shown outcome's price. */
  onPick?: (side: 'buy' | 'sell', level: number) => void;
}) {
  const model = useMemo(() => {
    const all = view ? depthRows(outcome === 'yes' ? view.depth : mirrorDepth(view.depth)) : { asks: [], bids: [] };
    return { ...bookLines(all, NEAR), full: bookLines(all, Infinity), spread: spreadPct(all) };
  }, [view, outcome]);
  const { asks, bids, spread } = model;
  const last = price === undefined ? null : outcome === 'yes' ? price : 1 - price;
  const toggle = <OutcomeToggle outcome={outcome} onOutcome={onOutcome} />;

  return (
    <section className={inTab ? 'flex min-h-0 flex-1 flex-col' : 'mt-8'} aria-label="The book">
      <div className={cn('flex items-center gap-3', inTab ? 'shrink-0 justify-end' : 'justify-between')}>
        {!inTab && <SectionHeading>Book</SectionHeading>}
        <div className="flex items-center gap-3">
          {view && !inTab && (
            <Dialog>
              <DialogTrigger className="cursor-pointer text-xs text-muted underline decoration-dotted underline-offset-2 hover:text-ink max-sm:flex max-sm:min-h-11 max-sm:items-center">
                Full book
              </DialogTrigger>
              <DialogContent className="w-[min(520px,calc(100vw-32px))]">
                <div className="mb-2 flex h-7 items-center gap-3 pr-8">
                  <DialogTitle className="font-serif text-lg font-normal">Book</DialogTitle>
                  <OutcomeToggle outcome={outcome} onOutcome={onOutcome} />
                </div>
                <ScrollableBookTable
                  lines={model.full}
                  spread={spread}
                  last={last}
                  outcome={outcome}
                  onPick={onPick}
                  label={`${outcome === 'yes' ? 'Yes' : 'No'} book, every level`}
                />
              </DialogContent>
            </Dialog>
          )}
          {toggle}
        </div>
      </div>
      {view && <MakerState state={maker} className="mt-1 shrink-0" />}
      {failed && !view && <p className="mt-2 text-muted">The book could not be read. It tries again.</p>}
      {!view && !failed && <p className="mt-2 text-muted">Reading the book…</p>}
      {view &&
        (inTab ? (
          <ScrollableBookTable
            lines={model.full}
            spread={spread}
            last={last}
            outcome={outcome}
            onPick={onPick}
            pickRow
            stickyHeader
            label={`${outcome === 'yes' ? 'Yes' : 'No'} book`}
            className="min-h-0 max-h-none flex-1 focus-visible:outline-1 focus-visible:outline-ink"
            tabIndex={0}
          />
        ) : (
          <BookTable
            asks={asks}
            bids={bids}
            spread={spread}
            last={last}
            outcome={outcome}
            onPick={onPick}
            label={`${outcome === 'yes' ? 'Yes' : 'No'} book`}
          />
        ))}
      {view && [...asks, ...bids].some((l) => l.kind === 'row' && l.r.yoursMicro > 0n) && <Legend />}
    </section>
  );
}

export type Line = { kind: 'row'; r: CumulativeRow } | { kind: 'gap'; key: string };

/**
 * The lines of each side, the asks far to near (the order drawn, top down) and the bids near to far. Beyond the
 * `near` rows only the viewer's own levels show, after one gap line, so that their orders are never out of sight.
 */
export function bookLines(all: DepthRows, near: number): { asks: Line[]; bids: Line[] } {
  const side = (rows: DepthRow[], tone: 'ask' | 'bid'): Line[] => {
    const sums = cumulative(rows);
    const shown: Line[] = sums.slice(0, near).map((r) => ({ kind: 'row', r }));
    const pinned: Line[] = sums
      .slice(near)
      .filter((r) => r.row.yoursMicro > 0n)
      .map((r) => ({ kind: 'row', r }));
    const gap: Line[] = pinned.length > 0 ? [{ kind: 'gap', key: `gap-${tone}` }] : [];
    return tone === 'ask' ? [...pinned.reverse(), ...gap, ...shown.reverse()] : [...shown, ...gap, ...pinned];
  };
  return { asks: side(all.asks, 'ask'), bids: side(all.bids, 'bid') };
}

function OutcomeToggle({ outcome, onOutcome }: { outcome: OutcomeLabel; onOutcome?: (outcome: OutcomeLabel) => void }) {
  return (
    <div className="inline-flex border border-rule text-xs" role="group" aria-label="Show the book as">
      {(['yes', 'no'] as const).map((o) => (
        <button
          key={o}
          type="button"
          aria-pressed={outcome === o}
          onClick={() => onOutcome?.(o)}
          className={cn(
            'min-h-7 px-3 max-sm:min-h-11 max-sm:px-5',
            outcome === o ? 'bg-ink text-bg' : 'text-muted hover:text-ink',
          )}
        >
          {o === 'yes' ? 'Yes' : 'No'}
        </button>
      ))}
    </div>
  );
}

/** The whole book in a scrollable box that starts at the spread. */
function ScrollableBookTable({
  lines,
  className,
  tabIndex,
  ...rest
}: Omit<Parameters<typeof BookTable>[0], 'asks' | 'bids'> & {
  lines: { asks: Line[]; bids: Line[] };
  className?: string;
  tabIndex?: number;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const { outcome } = rest;
  useEffect(() => {
    const el = box.current;
    const row = el?.querySelector<HTMLElement>('[aria-label="Spread and last price"]');
    if (el && row) el.scrollTop = row.offsetTop - el.clientHeight / 2 + row.offsetHeight / 2;
  }, [outcome]);
  return (
    <div
      ref={box}
      className={cn('relative max-h-[60dvh] overflow-y-auto [scrollbar-gutter:stable]', className)}
      tabIndex={tabIndex}
      role={tabIndex === undefined ? undefined : 'region'}
      aria-label={tabIndex === undefined ? undefined : 'Order book levels'}
    >
      <BookTable {...rest} asks={lines.asks} bids={lines.bids} />
    </div>
  );
}

function BookTable({
  asks,
  bids,
  spread,
  last,
  outcome,
  onPick,
  pickRow,
  stickyHeader,
  label,
}: {
  asks: Line[];
  bids: Line[];
  spread: number | null;
  last: number | null;
  outcome: OutcomeLabel;
  onPick?: (side: 'buy' | 'sell', level: number) => void;
  pickRow?: boolean;
  stickyHeader?: boolean;
  label: string;
}) {
  // Each level's bar against the largest single level shown.
  const max = barScale([...asks, ...bids].flatMap((l) => (l.kind === 'row' ? [l.r.row] : [])));
  const line = (l: Line, tone: 'ask' | 'bid'): ReactNode =>
    l.kind === 'gap' ? (
      <div key={l.key} role="row" aria-label="Levels not shown" className="h-4 px-2 leading-none text-muted">
        <span role="cell" aria-hidden>
          ⋯
        </span>
      </div>
    ) : (
      <Row key={l.r.row.key} r={l.r} max={max} tone={tone} outcome={outcome} pickRow={pickRow} onPick={onPick} />
    );
  return (
    <div className="mt-2 text-xs tabular-nums" role="table" aria-label={label}>
      <div
        role="row"
        className={cn(
          'grid grid-cols-3 px-2 py-1 text-[11px] text-muted uppercase',
          stickyHeader && 'sticky top-0 z-20 border-b border-rule bg-bg',
        )}
      >
        <span role="columnheader">Price</span>
        <span role="columnheader" className="text-right">
          Shares
        </span>
        <span role="columnheader" className="text-right">
          Total
        </span>
      </div>
      {asks.map((l) => line(l, 'ask'))}
      <div
        role="row"
        aria-label="Spread and last price"
        className="flex h-[22px] items-center justify-between border-y border-rule bg-highlight px-2 text-muted max-sm:h-8"
      >
        <span>Spread {spread === null ? '–' : `${spread.toFixed(1)}%`}</span>
        <span>Last {last === null ? '–' : pct(last, true)}</span>
      </div>
      {bids.map((l) => line(l, 'bid'))}
      {asks.length === 0 && bids.length === 0 && <p className="px-2 py-2 text-muted italic">No bids or asks.</p>}
    </div>
  );
}

/** The colours of a bar’s parts, one place for the bar and the legend. Dropping a part is deleting its line here. */
const PART = {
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
  pickRow,
}: {
  r: CumulativeRow;
  max: bigint;
  tone: 'ask' | 'bid';
  outcome: OutcomeLabel;
  onPick?: (side: 'buy' | 'sell', level: number) => void;
  pickRow?: boolean;
}) {
  const { row } = r;
  const bar = levelBar(r.row, max);
  const maker = row.makerTakenMicro + row.makerOpenMicro;
  const label = levelRangeLabel(row.from, row.to);
  const tip = `Market maker ${shares(maker, 1)} · Others ${shares(row.othersMicro, 1)} · Yours ${shares(row.yoursMicro, 1)}`;
  const color = tone === 'ask' ? 'text-down' : 'text-up';
  const tint = tone === 'ask' ? 'bg-down' : 'bg-up';
  // The price a click takes: for a band, the end nearest the price.
  const level = tone === 'ask' ? row.from : row.to;
  // Stretch the price button to the row without adding a second keyboard stop.
  const stretch = pickRow && !!onPick;
  return (
    <div role="row" title={tip} className="relative grid h-[22px] grid-cols-3 items-center px-2 max-sm:h-11">
      <span aria-hidden className="absolute inset-y-px right-0 left-0 flex">
        <span className="flex h-full" style={{ width: `${Math.min(100, bar.width)}%` }}>
          <span className={cn('h-full flex-1 opacity-30', tint)} />
          <span className={cn('h-full opacity-50', PART.yours.swatch)} style={{ width: `${bar.yours}%` }} />
        </span>
      </span>
      <span role="cell" className={cn('flex items-center gap-1 max-sm:self-stretch', !stretch && 'relative')}>
        {onPick ? (
          <Button
            type="button"
            size="text"
            variant="ghost"
            className={cn(
              'hover:underline max-sm:h-full max-sm:min-w-16 max-sm:text-left',
              tone === 'ask' ? 'text-down hover:text-down' : 'text-up hover:text-up',
              stretch &&
                'after:absolute after:inset-0 after:z-10 after:content-[""] hover:after:bg-ink/5 focus-visible:outline-none focus-visible:after:outline-1 focus-visible:after:-outline-offset-1 focus-visible:after:outline-ink',
            )}
            onClick={() => onPick(tone === 'ask' ? 'buy' : 'sell', level)}
            aria-label={`${tone === 'ask' ? 'Buy' : 'Sell'} ${outcome.toUpperCase()} at ${levelRangeLabel(level, level)}`}
          >
            <span className="relative">{label}</span>
          </Button>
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
