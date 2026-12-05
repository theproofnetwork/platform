'use client';

import { X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { shortDate } from '@/components/cards/useWidth';
import type { MarketJson } from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { Button, Input, SegmentedControl } from '@/components/ui';
import { CURRENCY, pct, shares } from '@/lib/format';
import { leanOf, yesTicks, type Lean } from '@/lib/matching';
import {
  confirmTimeline,
  fetchTimelineSnapshot,
  placeLimitOrder,
  previewTimeline,
  type ApiResult,
} from '@/lib/orders-client';
import { hasBook } from '@/lib/orders-ui';
import { shownYes } from '@/lib/reference-price';
import { listen, say } from '@/lib/ticket-link';
import { estimateTimeline } from '@/lib/timeline-estimate';
import {
  parseTicketUnits,
  ticketMoney,
  timelineOrderFor,
  type TimelinePreview,
  type TimelineRequest,
  type TimelineSnapshot,
} from '@/lib/timeline-ticket';
import { BeliefPlot } from './TradingWidget';

type Immediate = Exclude<TimelineRequest, { kind: 'limit' }>;
type Limit = Extract<TimelineRequest, { kind: 'limit' }>;
type Entry = {
  direction: Lean;
  order: ReturnType<typeof timelineOrderFor>;
  quantity: string;
  level: string;
  cap: string;
};
type Ticket = { request: Immediate; preview: TimelinePreview; key: string };
type Review = { status: 'loading' | 'ready' | 'sending' | 'unknown' | 'closed'; ticket?: Ticket; message?: string };
type LimitAttempt = { request: Limit; key: string; status: 'sending' | 'unknown' };

const emptyEntry: Entry = { direction: 'bid', order: timelineOrderFor('bid', null), quantity: '', level: '', cap: '' };
const SNAPSHOT_INTERVAL = 15_000;

function startOf(market: MarketJson): number {
  return shownYes(market.outcomes.find((outcome) => outcome.label === 'yes')?.price ?? 0.5, market.reference);
}

function totalOf(quote: TimelinePreview): bigint {
  return BigInt(quote.costMicro) + BigInt(quote.feeMicro);
}

function orderText(quote: TimelinePreview): string {
  const size = `${shares(quote.sharesMicro)} ${quote.outcome.toUpperCase()}`;
  return quote.side === 'buy'
    ? `Buy ${size} for at most ${ticketMoney(totalOf(quote))}`
    : `Sell ${size} for at least ${ticketMoney(-totalOf(quote))}`;
}

function orderError(result: Exclude<ApiResult<unknown>, { ok: true }>): string {
  const message = result.message?.trim();
  if (!message) return 'The quote is unavailable. Try again.';
  return message[0].toUpperCase() + message.slice(1) + (/[.!?]$/.test(message) ? '' : '.');
}

function uncertain(result: Exclude<ApiResult<unknown>, { ok: true }>): boolean {
  return result.status === 0 || result.status === 429 || result.status >= 500;
}

function blockedText(quote: TimelinePreview): string | null {
  if (quote.blocked === 'balance') return 'Available balance is too low for this order.';
  if (quote.blocked === 'shares') return 'You do not have enough available shares to sell.';
  if (quote.blocked === 'minimum') return 'This order is below the minimum size.';
  if (quote.sharesMicro === '0') {
    return quote.limitedBy.length ? 'No shares fit these limits.' : 'No trade is available at this belief.';
  }
  return null;
}

function TicketDate({ date, color }: { date?: string; color: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap font-mono text-xs font-semibold">
      <span className="size-2 shrink-0 rounded-full" aria-hidden="true" style={{ backgroundColor: color }} />
      {date ? shortDate(date) : 'Market date'}
    </span>
  );
}

function QuoteDetails({ quote }: { quote: TimelinePreview }) {
  const total = totalOf(quote);
  return (
    <div className="space-y-1 font-sans text-xs text-muted">
      <p>
        {total < 0n ? 'Proceeds' : 'Total'} {ticketMoney(total < 0n ? -total : total)} including{' '}
        {ticketMoney(BigInt(quote.feeMicro))} in fees.
      </p>
      {quote.positionAfter && (
        <p>
          Position after fill: {shares(quote.positionAfter.yes)} YES · {shares(quote.positionAfter.no)} NO
        </p>
      )}
      {quote.limitedBy.includes('depth') && <p>Available depth limits this trade.</p>}
      {quote.limitedBy.includes('balance') && <p>Your available balance limits this trade.</p>}
      {quote.limitedBy.includes('cap') && <p>Your spending cap limits this trade.</p>}
    </div>
  );
}

export function TimelineTicketWidget({
  markets,
  colorOf,
  pickedId,
  focusId,
  onPick,
  onHover,
  onFilled,
  now,
  range,
  bookMarketId,
  signedIn,
  revision,
}: {
  markets: MarketJson[];
  colorOf: (id: string) => string;
  pickedId: string | null;
  focusId: string | null;
  onPick: (id: string) => void;
  onHover: (id: string | null) => void;
  onFilled: () => void;
  range?: [number, number] | null;
  now: number;
  bookMarketId?: string;
  signedIn: boolean;
  revision: number;
}) {
  const open = markets.filter((m) => m.status === 'open' && !m.pause);
  const selected = open.find((m) => m.id === pickedId) ?? open.find((m) => m.id === bookMarketId) ?? open[0];
  const id = selected?.id;
  const book = selected ? hasBook(selected) : false;
  const [modes, setModes] = useState<Record<string, 'trade' | 'limit'>>({});
  const mode = id ? (modes[id] ?? 'trade') : 'trade';
  const [beliefs, setBeliefs] = useState<Record<string, number>>({});
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const [reviews, setReviews] = useState<Record<string, Review>>({});
  const [limitAttempts, setLimitAttempts] = useState<Record<string, LimitAttempt | undefined>>({});
  const [notice, setNotice] = useState<Record<string, string>>({});
  const [gesture, setGesture] = useState<{ marketId: string; belief: number } | null>(null);
  const [snapshots, setSnapshots] = useState<Record<string, ApiResult<TimelineSnapshot>>>({});
  const snapshotReads = useRef(new Map<string, { at: number; revision: number }>());
  const quoteRequests = useRef(new Map<string, AbortController>());
  const submissions = useRef(new Set<string>());
  const quantityInput = useRef<HTMLInputElement>(null);

  const entry = (id && entries[id]) || emptyEntry;
  const { side, outcome } = entry.order;
  const direction = entry.direction;
  const directionColor = direction === 'bid' ? OUTCOME.yes : OUTCOME.no;
  const quantity = parseTicketUnits(entry.quantity);
  const cap = parseTicketUnits(entry.cap);
  const limitLevel =
    /^\d{1,2}$/.test(entry.level) && Number(entry.level) >= 1 && Number(entry.level) <= 99 ? Number(entry.level) : null;
  const executionLimit = limitLevel === null ? null : yesTicks(outcome, limitLevel);
  const currentLimit = id ? limitAttempts[id] : undefined;
  const review = id ? reviews[id] : undefined;
  const locked = Boolean(currentLimit || review?.status === 'sending' || review?.status === 'unknown');
  const limitMode = mode === 'limit' && book;
  const currentSnapshot = id ? snapshots[id] : undefined;
  const gestureSnapshot = gesture ? snapshots[gesture.marketId] : undefined;
  const gestureCap = gesture ? entries[gesture.marketId]?.cap.trim() : undefined;
  const spendingCap = gestureCap ? parseTicketUnits(gestureCap) : undefined;
  const liveLimit =
    limitMode && currentSnapshot?.ok && executionLimit && quantity
      ? estimateTimeline(currentSnapshot.value, { kind: 'limit', outcome, side, size: quantity, limit: executionLimit })
      : null;
  const liveDrag =
    gesture && gestureSnapshot?.ok && spendingCap !== null
      ? estimateTimeline(gestureSnapshot.value, { kind: 'belief', belief: gesture.belief, cap: spendingCap })
      : null;

  const edit = useCallback(
    (marketId: string, patch: Partial<Omit<Entry, 'order'>>) => {
      const snapshot = snapshots[marketId];
      setEntries((previous) => {
        const current = previous[marketId] ?? emptyEntry;
        const next = { ...current, ...patch };
        // The order's funding stays fixed while its book preview refreshes.
        if (patch.direction !== undefined || patch.quantity !== undefined) {
          next.order = timelineOrderFor(
            next.direction,
            parseTicketUnits(next.quantity),
            snapshot?.ok ? snapshot.value.free : null,
          );
        }
        return { ...previous, [marketId]: next };
      });
    },
    [snapshots],
  );

  useEffect(() => {
    if (id) say({ kind: 'outcome', marketId: id, outcome: 'yes' });
  }, [id]);

  useEffect(() => {
    if (!bookMarketId) return;
    return listen(bookMarketId, (message) => {
      if (
        message.kind !== 'pick' ||
        submissions.current.has(bookMarketId) ||
        limitAttempts[bookMarketId] ||
        reviews[bookMarketId]?.status === 'unknown'
      )
        return;
      onPick(bookMarketId);
      setModes((previous) => ({ ...previous, [bookMarketId]: 'limit' }));
      edit(bookMarketId, {
        direction: leanOf(message.outcome, message.side),
        level: String(yesTicks(message.outcome, message.level)),
      });
      requestAnimationFrame(() => quantityInput.current?.focus());
    });
  }, [bookMarketId, onPick, limitAttempts, reviews, edit]);

  useEffect(() => {
    if (!id) return;
    const marketId = id;
    const reads = snapshotReads.current;
    let controller: AbortController | undefined;
    function load() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void fetchTimelineSnapshot(marketId, request.signal)
        .then((result) => {
          if (request.signal.aborted) return;
          if (result.ok) reads.set(marketId, { at: Date.now(), revision });
          setSnapshots((previous) => ({ ...previous, [marketId]: result }));
        })
        .catch(() => undefined);
    }
    const last = reads.get(marketId);
    if (!last || last.revision !== revision || Date.now() - last.at >= SNAPSHOT_INTERVAL) load();
    const timer = window.setInterval(load, SNAPSHOT_INTERVAL);
    return () => {
      window.clearInterval(timer);
      controller?.abort();
    };
  }, [id, revision]);

  useEffect(() => {
    const requests = quoteRequests.current;
    return () => {
      for (const controller of requests.values()) controller.abort();
    };
  }, []);

  // Reserve the release quote for explicit review. Live updates never change a ready ticket.
  function freeze(marketId: string, request: Immediate, message?: string) {
    quoteRequests.current.get(marketId)?.abort();
    const controller = new AbortController();
    quoteRequests.current.set(marketId, controller);
    setReviews((previous) => ({ ...previous, [marketId]: { status: 'loading', message } }));
    void previewTimeline(marketId, request, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        quoteRequests.current.delete(marketId);
        const next: Review = result.ok
          ? { status: 'ready', ticket: { request, preview: result.value, key: crypto.randomUUID() }, message }
          : { status: 'closed', message: [message, orderError(result)].filter(Boolean).join(' ') };
        setReviews((previous) => ({ ...previous, [marketId]: next }));
      })
      .catch(() => undefined);
  }

  function moveBelief(market: MarketJson, belief: number) {
    if (market.id !== id) onPick(market.id);
    setBeliefs((previous) => ({ ...previous, [market.id]: belief }));
    if (
      (modes[market.id] === 'limit' && hasBook(market)) ||
      submissions.current.has(market.id) ||
      reviews[market.id]?.status === 'unknown' ||
      limitAttempts[market.id]
    )
      return;
    setGesture({ marketId: market.id, belief });
  }

  function releaseBelief(market: MarketJson, belief: number) {
    setGesture(null);
    setBeliefs((previous) => ({ ...previous, [market.id]: belief }));
    if (
      (modes[market.id] === 'limit' && hasBook(market)) ||
      submissions.current.has(market.id) ||
      reviews[market.id]?.status === 'unknown' ||
      limitAttempts[market.id]
    )
      return;
    const field = entries[market.id]?.cap ?? '';
    const spendingCap = parseTicketUnits(field);
    if (field.trim() && spendingCap === null) return;
    freeze(market.id, { kind: 'belief', belief, capMicro: spendingCap?.toString() });
  }

  async function submitTrade(marketId: string, ticket: Ticket) {
    if (submissions.current.has(marketId) || limitAttempts[marketId]) return;
    submissions.current.add(marketId);
    setReviews((previous) => ({ ...previous, [marketId]: { status: 'sending', ticket } }));
    const result = await confirmTimeline(marketId, ticket.preview, ticket.key);
    submissions.current.delete(marketId);
    if (result.ok) {
      setReviews((previous) => ({ ...previous, [marketId]: { status: 'closed', message: 'Trade filled in full.' } }));
      onFilled();
    } else if (uncertain(result) || (reviews[marketId]?.status === 'unknown' && [401, 403].includes(result.status))) {
      setReviews((previous) => ({
        ...previous,
        [marketId]: {
          status: 'unknown',
          ticket,
          message: 'The result is unknown. Retry this same ticket to check its status.',
        },
      }));
    } else {
      freeze(
        marketId,
        ticket.request,
        `Order refused. ${orderError(result)} Review the updated quote before confirming.`,
      );
    }
  }

  async function submitLimit(marketId: string, attempt: LimitAttempt) {
    if (submissions.current.has(marketId) || reviews[marketId]?.status === 'unknown') return;
    submissions.current.add(marketId);
    setNotice((previous) => ({ ...previous, [marketId]: '' }));
    setLimitAttempts((previous) => ({ ...previous, [marketId]: { ...attempt, status: 'sending' } }));
    const { outcome, side, sharesMicro, limitLevel } = attempt.request;
    const result = await placeLimitOrder(marketId, { outcome, side, sharesMicro, limitLevel }, attempt.key);
    submissions.current.delete(marketId);
    if (result.ok) {
      setLimitAttempts((previous) => ({ ...previous, [marketId]: undefined }));
      setNotice((previous) => ({
        ...previous,
        [marketId]: 'Limit order placed. Check Open orders for any remainder.',
      }));
      edit(marketId, { quantity: '' });
      onFilled();
    } else if (uncertain(result) || (attempt.status === 'unknown' && [401, 403].includes(result.status))) {
      setLimitAttempts((previous) => ({ ...previous, [marketId]: { ...attempt, status: 'unknown' } }));
      setNotice((previous) => ({
        ...previous,
        [marketId]: 'The result is unknown. Retry this same limit order to check its status.',
      }));
    } else {
      setLimitAttempts((previous) => ({ ...previous, [marketId]: undefined }));
      setNotice((previous) => ({ ...previous, [marketId]: orderError(result) }));
    }
  }

  function chooseMode(next: 'trade' | 'limit') {
    if (!id || !selected) return;
    setModes((previous) => ({ ...previous, [id]: next }));
    if (next === 'limit' && !limitLevel) {
      const shown = startOf(selected);
      edit(id, { level: String(Math.max(1, Math.min(99, Math.round(shown * 100)))) });
    }
  }

  const starts = open.map(startOf);
  const points = open.map((m, i) => beliefs[m.id] ?? starts[i]);
  const activeTickets = Object.entries(reviews).filter(
    ([marketId, value]) => value.status !== 'closed' || marketId === id,
  );
  const otherAttempts = Object.entries(limitAttempts).filter(
    ([marketId, value]) => value && (marketId !== id || !limitMode),
  );

  if (!id && !activeTickets.length && !otherAttempts.length) return null;

  return (
    <section
      aria-label="Trading widget"
      className="grid border border-rule bg-card lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]"
    >
      <div className="min-w-0 border-rule p-4 max-lg:border-b lg:border-r">
        {open.length ? (
          <BeliefPlot
            markets={open}
            starts={starts}
            beliefs={points}
            colorOf={colorOf}
            pickedId={id ?? null}
            focusId={focusId}
            onHover={onHover}
            now={now}
            range={range}
            staged={new Set(activeTickets.map(([marketId]) => marketId))}
            onDrag={moveBelief}
            onRelease={releaseBelief}
            onCancel={() => setGesture(null)}
            onBeliefKey={(market, belief) => releaseBelief(market, belief)}
            activeBelief={
              gesture
                ? {
                    marketId: gesture.marketId,
                    label:
                      liveDrag && liveDrag.sharesMicro !== '0'
                        ? `${pct(gesture.belief)} · ${shares(liveDrag.sharesMicro)} ${liveDrag.outcome.toUpperCase()}`
                        : pct(gesture.belief),
                  }
                : undefined
            }
            limitMarker={
              limitMode && id && limitLevel
                ? {
                    marketId: id,
                    probability: limitLevel / 100,
                  }
                : undefined
            }
            onLimitDrag={(probability) => {
              if (id && !locked) {
                edit(id, { level: String(Math.round(probability * 100)) });
              }
            }}
          />
        ) : (
          <p className="py-10 text-center font-sans text-sm text-muted">No markets are open.</p>
        )}
        <div className="mt-2 min-h-24 border-t border-rule pt-3 font-sans text-sm" aria-live="polite">
          {gesture && spendingCap === null ? (
            <p className="text-down">Enter a positive spending cap to preview this trade.</p>
          ) : gesture && liveDrag ? (
            <>
              <p className="mb-1 font-semibold">
                {blockedText(liveDrag) ??
                  `Estimate · Buy ${shares(liveDrag.sharesMicro)} ${liveDrag.outcome.toUpperCase()}`}
              </p>
              <QuoteDetails quote={liveDrag} />
            </>
          ) : gesture ? (
            <p className="text-muted">
              {gestureSnapshot && !gestureSnapshot.ok ? orderError(gestureSnapshot) : 'Loading the market snapshot…'}
            </p>
          ) : (
            <p className="text-muted">
              {limitMode
                ? 'Drag the diamond to set your limit price. The round dot shows your belief.'
                : 'Drag a date’s belief dot to preview a trade. Release it to review a ticket for that date.'}
            </p>
          )}
        </div>
      </div>
      <div className="min-w-0 space-y-2.5 p-3">
        {selected && id && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <TicketDate date={selected.dueAt} color={colorOf(id)} />
              {book && (
                <SegmentedControl<'trade' | 'limit'>
                  aria-label="Order type"
                  className="min-w-48"
                  value={mode}
                  onValueChange={chooseMode}
                  options={[
                    { value: 'trade', label: 'Trade now' },
                    { value: 'limit', label: 'Limit order' },
                  ]}
                />
              )}
            </div>
            <SegmentedControl<Lean>
              aria-label="Order direction"
              value={direction}
              disabled={locked}
              onValueChange={(value) => edit(id, { direction: value })}
              options={[
                { value: 'bid', label: 'Bid', selectedClassName: OUTCOME.yes.selected },
                { value: 'ask', label: 'Ask', selectedClassName: OUTCOME.no.selected },
              ]}
            />
            <div className="flex flex-wrap items-end gap-x-3 gap-y-2 font-sans text-xs">
              <label className="grid gap-1">
                Shares
                <Input
                  ref={quantityInput}
                  className="w-24"
                  inputMode="decimal"
                  value={entry.quantity}
                  disabled={locked}
                  placeholder="0"
                  onChange={(event) => edit(id, { quantity: event.target.value })}
                />
              </label>
              {limitMode ? (
                <label className="grid gap-1">
                  YES limit (¢)
                  <Input
                    className="w-24"
                    inputMode="numeric"
                    value={entry.level}
                    disabled={locked}
                    onChange={(event) => edit(id, { level: event.target.value })}
                  />
                </label>
              ) : (
                <label className="grid gap-1">
                  Drag spending cap ({CURRENCY})
                  <Input
                    className="w-28"
                    inputMode="decimal"
                    value={entry.cap}
                    disabled={locked}
                    placeholder="Optional"
                    aria-invalid={Boolean(entry.cap.trim()) && cap === null}
                    onChange={(event) => edit(id, { cap: event.target.value })}
                  />
                </label>
              )}
            </div>
            {quantity && (
              <p className="font-sans text-xs text-muted">
                {side === 'buy' ? 'Buy' : 'Sell'} {shares(quantity)} {outcome.toUpperCase()}
                {limitMode && executionLimit && ` at ${executionLimit}¢ or better`}
              </p>
            )}
            {limitMode ? (
              <>
                <div className="font-sans text-xs text-muted" aria-live="polite">
                  {liveLimit ? (
                    <>
                      <p>
                        Est. {shares(liveLimit.filledMicro)} to fill · {shares(liveLimit.restingMicro)} to rest
                        {BigInt(liveLimit.escrowMicro) > 0n && ` · ${ticketMoney(BigInt(liveLimit.escrowMicro))} held`}
                      </p>
                      {BigInt(liveLimit.filledMicro) > 0n && (
                        <details className="mt-1">
                          <summary className="cursor-pointer">Estimated total and position</summary>
                          <QuoteDetails quote={liveLimit} />
                        </details>
                      )}
                      {blockedText(liveLimit) && <p className="text-down">{blockedText(liveLimit)}</p>}
                      {liveLimit.crossesOwn && (
                        <p className="text-down">This price may cross one of your open orders.</p>
                      )}
                    </>
                  ) : quantity && limitLevel ? (
                    <p>
                      {currentSnapshot && !currentSnapshot.ok
                        ? orderError(currentSnapshot)
                        : 'Loading the market snapshot…'}
                    </p>
                  ) : null}
                </div>
                <Button
                  type="button"
                  size="md"
                  disabled={
                    !signedIn ||
                    currentLimit?.status === 'sending' ||
                    (!currentLimit && (!quantity || !executionLimit || locked))
                  }
                  className={directionColor.strong}
                  onClick={() => {
                    if (currentLimit) void submitLimit(id, currentLimit);
                    else if (quantity && executionLimit)
                      void submitLimit(id, {
                        key: crypto.randomUUID(),
                        status: 'sending',
                        request: {
                          kind: 'limit',
                          side,
                          outcome,
                          sharesMicro: quantity.toString(),
                          limitLevel: executionLimit,
                        },
                      });
                  }}
                >
                  {currentLimit?.status === 'sending'
                    ? 'Placing order…'
                    : currentLimit
                      ? 'Retry limit order'
                      : direction === 'bid'
                        ? 'Place bid'
                        : 'Place ask'}
                </Button>
              </>
            ) : (
              <>
                {entry.cap.trim() && cap === null && (
                  <p className="font-sans text-xs text-down">Enter a positive spending cap.</p>
                )}
                <Button
                  type="button"
                  size="md"
                  variant="secondary"
                  disabled={!quantity || locked || review?.status === 'loading'}
                  onClick={() =>
                    quantity &&
                    freeze(id, {
                      kind: 'market',
                      outcome,
                      sharesMicro: (side === 'buy' ? quantity : -quantity).toString(),
                    })
                  }
                >
                  Review trade
                </Button>
              </>
            )}
            {notice[id] && (
              <p role="status" className="font-sans text-xs text-muted">
                {notice[id]}
              </p>
            )}
          </>
        )}
        {activeTickets.length > 0 && (
          <div className="space-y-2 border-t border-rule pt-2">
            {activeTickets
              .filter(([marketId]) => marketId !== gesture?.marketId)
              .map(([marketId, value]) => {
                const market = markets.find((m) => m.id === marketId);
                const quote = value.ticket?.preview;
                const blocked = quote ? blockedText(quote) : null;
                const color = colorOf(marketId);
                const status = value.status === 'loading' ? 'Quoting trade…' : blocked;
                const actionColor = quote && leanOf(quote.outcome, quote.side) === 'bid' ? OUTCOME.yes : OUTCOME.no;
                return (
                  <section
                    key={marketId}
                    className="space-y-1.5 border border-rule border-s-[3px] px-2 py-1.5"
                    style={{ borderInlineStartColor: color }}
                    aria-label={market ? `Trade ticket for ${shortDate(market.dueAt)}` : 'Trade ticket'}
                  >
                    <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1.5">
                      <TicketDate date={market?.dueAt} color={color} />
                      {value.ticket && !blocked && (
                        <Button
                          type="button"
                          size="sm"
                          className={`min-w-0 justify-self-start ${actionColor.strong}`}
                          disabled={!signedIn || value.status === 'sending' || Boolean(limitAttempts[marketId])}
                          onClick={() => value.ticket && void submitTrade(marketId, value.ticket)}
                        >
                          {value.status === 'sending'
                            ? 'Confirming trade…'
                            : value.status === 'unknown'
                              ? `Retry: ${orderText(value.ticket.preview)}`
                              : orderText(value.ticket.preview)}
                        </Button>
                      )}
                      {value.status === 'ready' && (
                        <button
                          type="button"
                          className="col-start-3 grid size-6 cursor-pointer place-items-center text-muted hover:text-ink max-sm:size-8"
                          aria-label="Dismiss ticket"
                          title="Dismiss ticket"
                          onClick={() =>
                            setReviews((previous) => {
                              const next = { ...previous };
                              delete next[marketId];
                              return next;
                            })
                          }
                        >
                          <X size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                    {(value.message || status) && (
                      <p role="status" className="font-sans text-xs text-muted">
                        {[value.message, status].filter(Boolean).join(' ')}
                      </p>
                    )}
                    {quote && (
                      <details className="font-sans text-xs text-muted">
                        <summary className="cursor-pointer">Fees and position</summary>
                        <QuoteDetails quote={quote} />
                      </details>
                    )}
                  </section>
                );
              })}
          </div>
        )}
        {otherAttempts.map(([marketId, attempt]) => {
          const market = markets.find((m) => m.id === marketId);
          const color = colorOf(marketId);
          return (
            attempt && (
              <div
                key={marketId}
                className="flex flex-wrap items-center gap-2 border border-rule border-s-[3px] px-2 py-1.5 font-sans text-xs"
                style={{ borderInlineStartColor: color }}
              >
                <TicketDate date={market?.dueAt} color={color} />
                <p>
                  {shares(attempt.request.sharesMicro)} shares at{' '}
                  {yesTicks(attempt.request.outcome, attempt.request.limitLevel)}¢ YES
                </p>
                <Button
                  type="button"
                  size="sm"
                  disabled={attempt.status === 'sending'}
                  onClick={() => void submitLimit(marketId, attempt)}
                >
                  {attempt.status === 'sending' ? 'Placing order…' : 'Retry limit order'}
                </Button>
              </div>
            )
          );
        })}
      </div>
    </section>
  );
}
