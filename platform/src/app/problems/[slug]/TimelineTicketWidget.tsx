'use client';

import { useEffect, useRef, useState } from 'react';
import { shortDate } from '@/components/cards/useWidth';
import type { MarketJson } from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { Button, Input, SegmentedControl } from '@/components/ui';
import { CURRENCY, pct, shares } from '@/lib/format';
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
  type TimelinePreview,
  type TimelineRequest,
  type TimelineSnapshot,
} from '@/lib/timeline-ticket';
import { BeliefPlot } from './TradingWidget';

type Immediate = Exclude<TimelineRequest, { kind: 'limit' }>;
type Limit = Extract<TimelineRequest, { kind: 'limit' }>;
type Action = 'buy:yes' | 'buy:no' | 'sell:yes' | 'sell:no';
type Entry = { action: Action; quantity: string; level: string; cap: string };
type Ticket = { request: Immediate; preview: TimelinePreview; key: string };
type Review = { status: 'loading' | 'ready' | 'sending' | 'unknown' | 'closed'; ticket?: Ticket; message?: string };
type LimitAttempt = { request: Limit; key: string; status: 'sending' | 'unknown' };

const emptyEntry: Entry = { action: 'buy:yes', quantity: '', level: '', cap: '' };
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
  const [side, outcome] = entry.action.split(':') as ['buy' | 'sell', 'yes' | 'no'];
  const quantity = parseTicketUnits(entry.quantity);
  const cap = parseTicketUnits(entry.cap);
  const limitLevel =
    /^\d{1,2}$/.test(entry.level) && Number(entry.level) >= 1 && Number(entry.level) <= 99 ? Number(entry.level) : null;
  const currentLimit = id ? limitAttempts[id] : undefined;
  const review = id ? reviews[id] : undefined;
  const locked = Boolean(currentLimit || review?.status === 'sending' || review?.status === 'unknown');
  const limitMode = mode === 'limit' && book;
  const currentSnapshot = id ? snapshots[id] : undefined;
  const gestureSnapshot = gesture ? snapshots[gesture.marketId] : undefined;
  const gestureCap = gesture ? entries[gesture.marketId]?.cap.trim() : undefined;
  const spendingCap = gestureCap ? parseTicketUnits(gestureCap) : undefined;
  const liveLimit =
    limitMode && currentSnapshot?.ok && limitLevel && quantity
      ? estimateTimeline(currentSnapshot.value, { kind: 'limit', outcome, side, size: quantity, limit: limitLevel })
      : null;
  const liveDrag =
    gesture && gestureSnapshot?.ok && spendingCap !== null
      ? estimateTimeline(gestureSnapshot.value, { kind: 'belief', belief: gesture.belief, cap: spendingCap })
      : null;

  function edit(marketId: string, patch: Partial<Entry>) {
    setEntries((previous) => ({
      ...previous,
      [marketId]: { ...emptyEntry, ...previous[marketId], ...patch },
    }));
  }

  useEffect(() => {
    if (id) say({ kind: 'outcome', marketId: id, outcome });
  }, [id, outcome]);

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
      edit(bookMarketId, { action: `${message.side}:${message.outcome}`, level: String(message.level) });
      requestAnimationFrame(() => quantityInput.current?.focus());
    });
  }, [bookMarketId, onPick, limitAttempts, reviews]);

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
      edit(id, { level: String(Math.max(1, Math.min(99, Math.round((outcome === 'yes' ? shown : 1 - shown) * 100)))) });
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
                    probability: (outcome === 'yes' ? limitLevel : 100 - limitLevel) / 100,
                  }
                : undefined
            }
            onLimitDrag={(probability) => {
              if (id && !locked) {
                edit(id, { level: String(Math.round((outcome === 'yes' ? probability : 1 - probability) * 100)) });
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
      <div className="min-w-0 space-y-3 p-4">
        {selected && id && (
          <>
            <SegmentedControl<'trade' | 'limit'>
              aria-label="Order type"
              value={limitMode ? 'limit' : 'trade'}
              onValueChange={(value) => {
                if (value === 'trade' || book) chooseMode(value);
              }}
              options={[
                { value: 'trade', label: 'Trade now' },
                ...(book ? [{ value: 'limit' as const, label: 'Limit order' }] : []),
              ]}
            />
            {open.length > 1 && (
              <SegmentedControl
                aria-label="Market date"
                value={id}
                onValueChange={onPick}
                className="overflow-x-auto pb-1"
                options={open.map((m) => ({
                  value: m.id,
                  label: (
                    <span className="inline-flex items-center gap-1.5 whitespace-nowrap px-1 font-mono text-xs">
                      <span className="size-2 rounded-full" style={{ backgroundColor: colorOf(m.id) }} />
                      {shortDate(m.dueAt)}
                    </span>
                  ),
                }))}
              />
            )}
            <SegmentedControl<'buy' | 'sell'>
              aria-label="Buy or sell"
              value={side}
              disabled={locked}
              onValueChange={(value) => edit(id, { action: `${value}:${outcome}` })}
              options={[
                { value: 'buy', label: 'Buy' },
                { value: 'sell', label: 'Sell' },
              ]}
            />
            <SegmentedControl<'yes' | 'no'>
              aria-label="Yes or No"
              size="lg"
              value={outcome}
              disabled={locked}
              onValueChange={(value) =>
                edit(id, {
                  action: `${side}:${value}`,
                  ...(limitLevel ? { level: String(100 - limitLevel) } : {}),
                })
              }
              options={(['yes', 'no'] as const).map((value) => ({
                value,
                label: (
                  <>
                    {value === 'yes' ? 'Yes' : 'No'}{' '}
                    <span className="font-mono font-medium">
                      {pct(value === 'yes' ? startOf(selected) : 1 - startOf(selected))}
                    </span>
                  </>
                ),
                selectedClassName: `${OUTCOME[value].selected} data-[state=off]:bg-highlight data-[state=off]:text-subtle`,
              }))}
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
                  Limit price (¢)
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
            {limitMode ? (
              <>
                <div className="min-h-16 font-sans text-sm" aria-live="polite">
                  {liveLimit ? (
                    <>
                      <p className="mb-1 font-semibold">
                        {side === 'buy' ? 'Bid for' : 'Offer'} {shares(liveLimit.sharesMicro)} {outcome.toUpperCase()}{' '}
                        at {limitLevel}¢.
                      </p>
                      <p className="text-xs text-muted">
                        {shares(liveLimit.filledMicro)} would fill now · {shares(liveLimit.restingMicro)} would rest at
                        the latest snapshot.
                        {side === 'buy' &&
                          BigInt(liveLimit.escrowMicro) > 0n &&
                          ` ${ticketMoney(BigInt(liveLimit.escrowMicro))} would be held.`}
                      </p>
                      {BigInt(liveLimit.filledMicro) > 0n && <QuoteDetails quote={liveLimit} />}
                      {blockedText(liveLimit) && <p className="text-xs text-down">{blockedText(liveLimit)}</p>}
                      {liveLimit.crossesOwn && (
                        <p className="text-xs text-down">This price may cross one of your open orders.</p>
                      )}
                    </>
                  ) : (
                    <p className="text-xs text-muted">
                      {!quantity || !limitLevel
                        ? 'Set a price from 1¢ to 99¢ and enter the number of shares.'
                        : currentSnapshot && !currentSnapshot.ok
                          ? orderError(currentSnapshot)
                          : 'Loading the market snapshot…'}
                    </p>
                  )}
                </div>
                <Button
                  type="button"
                  disabled={
                    !signedIn ||
                    currentLimit?.status === 'sending' ||
                    (!currentLimit && (!quantity || !limitLevel || locked))
                  }
                  className={OUTCOME[outcome].strong}
                  onClick={() => {
                    if (currentLimit) void submitLimit(id, currentLimit);
                    else if (quantity && limitLevel)
                      void submitLimit(id, {
                        key: crypto.randomUUID(),
                        status: 'sending',
                        request: { kind: 'limit', side, outcome, sharesMicro: quantity.toString(), limitLevel },
                      });
                  }}
                >
                  {currentLimit?.status === 'sending'
                    ? 'Placing order…'
                    : currentLimit
                      ? 'Retry limit order'
                      : 'Place limit order'}
                </Button>
              </>
            ) : (
              <>
                {entry.cap.trim() && cap === null && (
                  <p className="font-sans text-xs text-down">Enter a positive spending cap.</p>
                )}
                <Button
                  type="button"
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
          <div className="space-y-3 border-t border-rule pt-3">
            {activeTickets
              .filter(([marketId]) => marketId !== gesture?.marketId)
              .map(([marketId, value]) => {
                const market = markets.find((m) => m.id === marketId);
                const quote = value.ticket?.preview;
                const blocked = quote ? blockedText(quote) : null;
                return (
                  <div
                    key={marketId}
                    className="space-y-2"
                    aria-label={market ? `Trade ticket for ${shortDate(market.dueAt)}` : 'Trade ticket'}
                  >
                    <div className="flex items-start justify-between gap-2">
                      {market && <p className="font-mono text-xs font-semibold">{shortDate(market.dueAt)}</p>}
                      {value.status === 'ready' && (
                        <button
                          type="button"
                          className="cursor-pointer font-sans text-xs text-muted underline"
                          onClick={() =>
                            setReviews((previous) => {
                              const next = { ...previous };
                              delete next[marketId];
                              return next;
                            })
                          }
                        >
                          Dismiss ticket
                        </button>
                      )}
                    </div>
                    {value.message && (
                      <p role="status" className="font-sans text-xs text-muted">
                        {value.message}
                      </p>
                    )}
                    {value.status === 'loading' && (
                      <p role="status" className="font-sans text-xs text-muted">
                        Quoting trade…
                      </p>
                    )}
                    {quote && <QuoteDetails quote={quote} />}
                    {blocked && (
                      <p role="status" className="font-sans text-xs text-muted">
                        {blocked}
                      </p>
                    )}
                    {value.ticket && !blocked && (
                      <Button
                        type="button"
                        disabled={!signedIn || value.status === 'sending' || Boolean(limitAttempts[marketId])}
                        className={OUTCOME[value.ticket.preview.outcome].strong}
                        onClick={() => value.ticket && void submitTrade(marketId, value.ticket)}
                      >
                        {value.status === 'sending'
                          ? 'Confirming trade…'
                          : value.status === 'unknown'
                            ? `Retry: ${orderText(value.ticket.preview)}`
                            : orderText(value.ticket.preview)}
                      </Button>
                    )}
                  </div>
                );
              })}
          </div>
        )}
        {otherAttempts.map(([marketId, attempt]) => {
          const market = markets.find((m) => m.id === marketId);
          return (
            attempt && (
              <div key={marketId} className="space-y-2 border-t border-rule pt-3 font-sans text-xs">
                <p>
                  {market && shortDate(market.dueAt)} · {shares(attempt.request.sharesMicro)}{' '}
                  {attempt.request.outcome.toUpperCase()} at {attempt.request.limitLevel}¢
                </p>
                <Button
                  type="button"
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
