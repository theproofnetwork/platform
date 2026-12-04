'use client';

import { useEffect, useMemo, useState } from 'react';
import { Button, cn, Fine, Panel } from '@/components/ui';
import {
  barParts,
  depthRows,
  groupRows,
  levelRangeLabel,
  nearest,
  rowTotal,
  widest,
  type DepthRow,
  type DepthRows,
} from '@/lib/book-depth';
import { fetchBook, makerInfo, type BookView, type MakerStateJson } from '@/lib/book-view';
import type { MakerStateInfo } from '@/lib/maker-state';
import { pct, shares } from '@/lib/format';
import { MakerState } from './MakerState';

/** Levels shown on each side of the price until the whole book is asked for. */
const NEAR = 5;
/** The whole book is summed in bands this wide, in percentage points, so that it is about ten rows a side. */
const BAND = 10;

/**
 * The depth of a market with a book (issue #219), read from `GET /markets/{id}/book` and read again with the page's own
 * refresh: `tick` is whatever changes when the page reads the market again. Nothing is drawn for a market that has
 * no book.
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
    />
  );
}

/**
 * What is offered at each level, the maker's apart from other people's and the viewer's own, with the YES price
 * between what buyers can take and what sellers can sell into. A list of bars, one level a row, which holds at 360 px:
 * the nearest levels first and the whole book in bands of ten points on request. Read only and anonymous (only sums by
 * level, and "yours" for the viewer's own orders). Apart from the fetch so that every state can be drawn from data.
 */
export function BookDepthView({
  view,
  failed,
  maker,
  price,
}: {
  view: BookView | null;
  failed: boolean;
  maker: MakerStateInfo;
  price?: number;
}) {
  const [whole, setWhole] = useState(false);
  const rows = useMemo(() => (view ? depthRows(view.depth) : null), [view]);
  const shown: DepthRows | null = rows && (whole ? groupRows(rows, BAND) : nearest(rows, NEAR));
  const more = rows ? rows.asks.length > NEAR || rows.bids.length > NEAR : false;
  const max = shown ? widest(shown) : 0n;

  return (
    <Panel title="Book" aria-label="The book" className="mt-8">
      {view && <MakerState state={maker} />}
      {failed && !view && <p className="text-muted">The book could not be read. It tries again.</p>}
      {!view && !failed && <p className="text-muted">Reading the book…</p>}
      {shown && (
        <>
          <Side title="YES for sale" rows={[...shown.asks].reverse()} max={max} />
          <div
            className="my-1 flex items-baseline justify-between border-y border-rule bg-highlight px-2 py-1 font-semibold tabular-nums"
            aria-label="The YES price now"
          >
            <span>YES now</span>
            <span>{price === undefined ? '' : pct(price, true)}</span>
          </div>
          <Side title="YES wanted" rows={shown.bids} max={max} />
          {shown.asks.length === 0 && shown.bids.length === 0 && (
            <p className="mt-2 text-muted italic">Nothing is offered right now.</p>
          )}
          <Legend />
          {more && (
            <Button
              variant="subtle"
              size="md"
              className="mt-2 w-full max-sm:min-h-11"
              aria-pressed={whole}
              onClick={() => setWhole((v) => !v)}
            >
              {whole ? 'Show only the nearest levels' : 'Show the whole book'}
            </Button>
          )}
        </>
      )}
    </Panel>
  );
}

/** One side of the book: a title and its rows, in the order given. */
function Side({ title, rows, max }: { title: string; rows: DepthRow[]; max: bigint }) {
  return (
    <section aria-label={title}>
      <h4 className="mt-2 mb-0.5 text-[13px] text-muted">{title}</h4>
      {rows.length === 0 ? (
        <p className="py-1 text-[13px] text-faint italic">Nothing offered.</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {rows.map((row) => (
            <Row key={row.key} row={row} max={max} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** What a row says to a screen reader: its levels and who offers how much. */
function describe(row: DepthRow): string {
  const parts = [
    row.makerTakenMicro + row.makerOpenMicro > 0n && `the maker ${shares(row.makerTakenMicro + row.makerOpenMicro, 1)}`,
    row.othersMicro > 0n && `others ${shares(row.othersMicro, 1)}`,
    row.yoursMicro > 0n && `yours ${shares(row.yoursMicro, 1)}`,
  ].filter(Boolean);
  const taken = row.makerTakenMicro > 0n ? ', the maker has traded here' : '';
  return `${levelRangeLabel(row.from, row.to)}: ${parts.join(', ')} shares${taken}`;
}

function Row({ row, max }: { row: DepthRow; max: bigint }) {
  const bar = barParts(row, max);
  const part = (width: number, className: string) =>
    width > 0 ? <span className={cn('h-full', className)} style={{ width: `${width}%` }} /> : null;
  return (
    <li aria-label={describe(row)} className="grid min-h-7 grid-cols-[4.5rem_minmax(0,1fr)_3.75rem] items-center gap-2">
      <span className="text-[13px] tabular-nums">{levelRangeLabel(row.from, row.to)}</span>
      <span aria-hidden className="flex h-3.5 bg-rule-soft">
        {part(bar.makerTaken, 'bg-subtle')}
        {part(bar.makerOpen, 'bg-rule-strong')}
        {part(bar.others, 'bg-accent/55')}
        {part(bar.yours, 'bg-accent')}
      </span>
      <span aria-hidden className="text-right text-[13px] tabular-nums">
        {shares(rowTotal(row), 1)}
      </span>
    </li>
  );
}

function Legend() {
  const key = (className: string, label: string) => (
    <span className="inline-flex items-center gap-1">
      <span aria-hidden className={cn('inline-block size-2.5', className)} />
      {label}
    </span>
  );
  return (
    <Fine as="div" className="mt-2.5 flex flex-wrap gap-x-3 gap-y-1">
      {key('bg-rule-strong', 'Maker, untouched')}
      {key('bg-subtle', 'Maker, traded here')}
      {key('bg-accent/55', 'Others')}
      {key('bg-accent', 'Yours')}
      <span className="basis-full">Numbers are shares. A level is the YES price from which an order reaches it.</span>
    </Fine>
  );
}
