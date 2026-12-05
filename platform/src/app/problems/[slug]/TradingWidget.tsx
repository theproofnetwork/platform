'use client';

import { TriangleAlert, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState, type PointerEvent } from 'react';
import { shortDate, useWidth } from '@/components/cards/useWidth';
import type { MarketJson, PositionJson } from '@/components/market-types';
import { refusal } from '@/components/orders';
import { SignInLink } from '@/components/SignInLink';
import { Button, cn, Input, Note, SegmentedControl, Tip } from '@/components/ui';
import { carriedStakes, STAKE_PARAM, stakeParams } from '@/lib/carry-stake';
import { incoherent } from '@/lib/forecast';
import { CURRENCY, money, pct } from '@/lib/format';
import { curveOf } from '@/lib/maker-ui';
import { hasBook } from '@/lib/orders-ui';
import { dragTo, sizeTo } from '@/lib/timeline-limit';
import { shownYes } from '@/lib/reference-price';
import {
  afterPlacing,
  beliefOf,
  betBlocked,
  boundNote,
  legsOf,
  legStart,
  orderBound,
  orderShares,
  parseAmount,
  placeable,
  placementOrder,
  stageForTarget,
  stagedPrice,
  stagedShares,
  stageProblem,
  stageTotals,
  type PlacedLeg,
  type Stage,
} from '@/lib/staging';
import { track } from '@/lib/track';
import { MarketContract } from './MarketContract';
import { TimelineLimitOrders, type LimitBelief } from './TimelineLimitOrders';

/** The maker's YES price: where a stage trades from, since the engine prices an order from the maker's state. */
function yesOf(m: MarketJson): number {
  return m.outcomes.find((o) => o.label === 'yes')?.price ?? 0.5;
}

/**
 * The YES price the widget shows for a market (#219): its reference price when it has one, else the maker's, as the
 * Prediction tab's plot and the estimate read it, so that the two draw a book or an LMSR market at the same height.
 * The reference price stays inside the maker's quote, so it is within a level of `yesOf`.
 */
function shownOf(m: MarketJson): number {
  return shownYes(yesOf(m), m.reference);
}

/** The size a limit order from the timeline starts with, until one is typed (#219). */
const LIMIT_DEFAULT_MICRO = 10_000_000;

/** Micro-units as a typed amount: 300000000 → "+300", −12500000 → "-12.5". */
function amountText(micro: number): string {
  const v = micro / 1e6;
  return `${v > 0 ? '+' : ''}${Number.isInteger(v) ? v : v.toFixed(2).replace(/0$/, '')}`;
}

/**
 * The trading widget (issue #77): bet on several of a problem's markets at
 * once. The plot shows each open market's due date and YES price (the
 * dashed "market" line) and the viewer's belief (the solid line), which
 * starts at the market price, whatever they hold (#78). Dragging anywhere
 * moves the closest market's dot, which stages the trade from the market
 * price to the belief, the bar showing it (green up, red down): moving
 * against shares held sells those first, then buys the other side with the
 * rest (`lib/staging.ts`). A click picks a market, and its amount can be typed
 * (+ buys, − sells) with Yes or No. "Bet" places every staged trade, the
 * sales first, each bounded by its amount staged.
 *
 * Signed out, "Sign in" and "Sign up" return to the page with what is
 * staged in its address (`lib/carry-stake.ts`, issue #92), and the box opens
 * with it again: filled in, never placed.
 */
export function TradingWidget({
  markets,
  colorOf,
  pickedId,
  focusId,
  onPick,
  onHover,
  signedIn,
  positions,
  onFilled,
  now,
  range,
  carried = null,
  mode = 'market',
}: {
  markets: MarketJson[];
  colorOf: (id: string) => string;
  pickedId: string | null;
  focusId: string | null;
  onPick: (id: string) => void;
  onHover: (id: string | null) => void;
  signedIn: boolean;
  positions: PositionJson[];
  onFilled: () => void;
  /** The part of the timeline shown, as zoomed on the Prediction tab (#77); all of it when left out. */
  range?: [number, number] | null;
  now: number;
  /** `?stake=` as the address had it, untrusted: the stages kept through sign-in (#92). */
  carried?: string | null;
  /**
   * Opened from the Limit tab (#219): each belief on a book market becomes a limit order at the believed price
   * (`TimelineLimitOrders`), not a market order; LMSR markets are left out.
   */
  mode?: 'market' | 'limit';
}) {
  const router = useRouter();
  // A market an admin paused (issue #16) trades no more until it is resumed.
  const open = markets.filter((m) => m.status === 'open' && !m.pause);
  const [stages, setStages] = useState<Stage[]>(() => carriedStakes(carried, markets, positions));
  // Read once: off the address again, so a reload or a shared link after betting doesn't stage it twice.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(STAKE_PARAM)) return;
    url.searchParams.delete(STAKE_PARAM);
    window.history.replaceState(null, '', url);
  }, []);
  // Each leg's order in flight (by `<market>:<before|main>`) and its idempotency key, kept across retries (`place`).
  const keys = useRef(new Map<string, { stage: string; shares: bigint; key: string }>());
  // Markets whose last try may or may not have filled (no answer came back): their stage is locked until
  // Bet is pressed again, which asks with the same key, so it can't become a second order (#78's review).
  const [unresolved, setUnresolved] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<{ ok: boolean; text: string }[]>([]);
  // What is typed in the amount box for the picked market, while it is being typed.
  const [draft, setDraft] = useState<string | null>(null);
  // The Limit tab's beliefs (#219), by market: the YES price dragged to and the amount to spend on it.
  const [limitBeliefs, setLimitBeliefs] = useState<Map<string, LimitBelief>>(new Map());
  // The size a new limit order starts with: the last amount typed, else $10 (#219). Never from the drag: in limit
  // mode the dot is the limit price only, and the size is its own input.
  const [lastAmount, setLastAmount] = useState(LIMIT_DEFAULT_MICRO);
  const limitMode = mode === 'limit';
  const setLimitBelief = (id: string, next: LimitBelief | null) =>
    setLimitBeliefs((all) => {
      const copy = new Map(all);
      if (next) copy.set(id, next);
      else copy.delete(id);
      return copy;
    });

  const selected = open.find((m) => m.id === pickedId) ?? null;
  const stageOf = (id: string) => stages.find((s) => s.marketId === id);
  // Shares held, in micro-shares, as numbers: for sizing and drawing only.
  const heldOf = (m: MarketJson, side: 'yes' | 'no') =>
    Number(positions.find((p) => p.marketId === m.id && p.outcome === side)?.sharesMicro ?? '0');
  const belief = (m: MarketJson) => beliefOf(yesOf(m), curveOf(m), stageOf(m.id) ?? null, shownOf(m));
  const setStage = (marketId: string, staged: Omit<Stage, 'marketId'> | null) => {
    let s = staged;
    // Locked while Bet is sending, and a "?" stage afterwards: it can only be retried (#78's review), so
    // neither an edit nor a clear can turn an order that may have filled into a second one.
    if (busy || unresolved.has(marketId)) return;
    // A stage removed, or changed, is a new order next time: its old keys go with it.
    keys.current.delete(`${marketId}:before`);
    keys.current.delete(`${marketId}:main`);
    // A typed sale fixes its shares now, at the price shown, never more than held (#78's review): Bet sells
    // those, and the amount is what they must fetch at least.
    const m = markets.find((x) => x.id === marketId);
    if (s && m && s.amountMicro < 0 && s.sharesMicro === undefined && !s.before) {
      const n = orderShares(yesOf(m), curveOf(m), s);
      if (n !== null) s = { ...s, sharesMicro: Math.max(Number(n), -heldOf(m, s.side)) };
    }
    const next = s;
    setStages((all) => {
      const rest = all.filter((x) => x.marketId !== marketId);
      // Newest first in the list, as the mockup's: the market being worked on on top.
      return next ? [{ marketId, ...next }, ...rest] : rest;
    });
  };

  const openIds = open.map((m) => m.id);
  // What is listed, totalled and placed: stages with an amount, on a market still open, and "?" stages
  // even on a market that has closed since, until Bet resolves them (#98's review).
  const staged = placeable(stages, openIds, [...unresolved]);
  if (open.length === 0 && staged.length === 0) return null;
  const blocked = signedIn && !busy ? betBlocked(stages, openIds, [...unresolved]) : null;
  // What sign-in and sign-up add to this page's address on the way back: the market, what is staged (#92).
  const carry = signedIn ? undefined : stakeParams(markets, pickedId, staged);
  const { buysMicro, salesMicro } = stageTotals(staged);
  const beliefs = limitMode ? open.map((m) => limitBeliefs.get(m.id)?.q ?? shownOf(m)) : open.map(belief);
  // Where each belief starts: the market price (#78), as the timeline shows it (#219).
  const starts = open.map(shownOf);
  const held = (m: MarketJson, side: 'yes' | 'no') =>
    BigInt(positions.find((p) => p.marketId === m.id && p.outcome === side)?.sharesMicro ?? '0');

  async function place() {
    setBusy(true);
    setNotes([]);
    const out: { ok: boolean; text: string }[] = [];
    const filled: PlacedLeg[] = [];
    const resolved: string[] = [];
    const lost: string[] = [];
    // Markets whose sale didn't fill (refused, unplaceable or unanswered): their buy waits for it, so a buy is
    // never placed without the sale it was sized after (#78).
    const waiting = new Set<string>();
    // Every sale first, then the buys (#78): a market's sale before its buy, and the sales' money there for the buys.
    for (const leg of placementOrder(staged)) {
      const s = staged.find((x) => x.marketId === leg.marketId)!;
      const m = markets.find((x) => x.id === leg.marketId)!;
      const label = `${shortDate(m.dueAt)} ${leg.side.toUpperCase()}`;
      const hold = () => leg.role === 'before' && waiting.add(leg.marketId);
      if (waiting.has(leg.marketId)) {
        out.push({ ok: false, text: `${label}: not placed, as the sale before it didn’t go through.` });
        continue;
      }
      // One order per leg, sized and keyed at its first try and kept until it fills or is refused:
      // a retry after a network error is the same order (same shares, same key), so it can't fill twice,
      // even when a poll in between has moved the price, by our own fill or anyone's.
      const slot = `${leg.marketId}:${leg.role}`;
      const stage = `${leg.side}:${leg.amountMicro}:${leg.sharesMicro ?? ''}`;
      const kept = keys.current.get(slot);
      let n: bigint;
      let key: string;
      if (kept?.stage === stage) {
        n = kept.shares;
        key = kept.key;
      } else {
        // A stage's own leg starts from the price its sale leaves behind.
        const from = leg.role === 'main' ? legStart(yesOf(m), curveOf(m), s) : yesOf(m);
        const problem = from === null ? 'more than the market can pay back.' : stageProblem(from, curveOf(m), leg);
        const sized = from === null ? null : orderShares(from, curveOf(m), leg);
        if (problem || sized === null) {
          out.push({ ok: false, text: `${label}: ${problem ?? 'too small to trade.'}` });
          hold();
          continue;
        }
        n = sized;
        key = crypto.randomUUID();
        keys.current.set(slot, { stage, shares: n, key });
        // A sale sized now fixes the buy after it too, from the same price (#78's review): if the sale's answer
        // is lost and Bet replays it, a poll in between already shows its effect, and sizing the buy then would
        // apply the sale twice and buy too little.
        if (leg.role === 'before') {
          const mainFrom = legStart(yesOf(m), curveOf(m), s);
          const main = { side: s.side, amountMicro: s.amountMicro, sharesMicro: s.sharesMicro };
          const mainShares = mainFrom === null ? null : orderShares(mainFrom, curveOf(m), main);
          if (mainShares !== null)
            keys.current.set(`${leg.marketId}:main`, {
              stage: `${main.side}:${main.amountMicro}:${main.sharesMicro ?? ''}`,
              shares: mainShares,
              key: crypto.randomUUID(),
            });
        }
      }
      try {
        const res = await fetch(`/api/v1/markets/${m.id}/orders`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            outcome: leg.side,
            sharesMicro: n.toString(),
            // Bounded by the amount shown, not by a fresh quote: if the price moved, the order is refused.
            maxCostMicro: orderBound(leg).toString(),
            idempotencyKey: key,
          }),
        });
        const body = await res.json();
        if (res.ok) {
          resolved.push(leg.marketId);
          filled.push(leg);
          keys.current.delete(slot);
          track('order_placed', { side: n > 0n ? 'buy' : 'sell', outcome: leg.side });
          const c = BigInt(body.costMicro);
          out.push({
            ok: true,
            // A replay is the earlier try's order, which had filled after all: nothing new happened.
            text: body.replayed
              ? `${label}: already placed earlier, ${n > 0n ? 'bought' : 'sold'} for ${money(c < 0n ? -c : c)}.`
              : `${label}: ${n > 0n ? 'bought' : 'sold'} for ${money(c < 0n ? -c : c)}.`,
          });
        } else {
          track('order_refused', { reason: String(body.error?.code ?? res.status) });
          const refused = refusal(res.status, body);
          if (refused.unknown) {
            // A 5xx can come from a gateway after the order committed: as after a network error, the
            // stage stays locked with its key, and Bet again resolves it.
            lost.push(leg.marketId);
            hold();
            out.push({
              ok: false,
              text: `${label}: the server failed. It may or may not have gone through; check your trades, or press Bet again (it can't fill twice).`,
            });
            continue;
          }
          hold();
          // Signed out, forbidden or rate limited: the handler never looked at the order, so this says nothing
          // about an earlier try whose answer was lost (#78's review). Such a stage stays "?", its key kept, so
          // the next Bet replays it instead of placing a second order.
          if (res.status === 401 || res.status === 403 || res.status === 429) {
            if (unresolved.has(leg.marketId)) lost.push(leg.marketId);
            else resolved.push(leg.marketId);
            out.push({ ok: false, text: `${label}: ${refused.result.text}` });
            continue;
          }
          resolved.push(leg.marketId);
          // A refused order is final: the next try is a new order.
          if (!refused.keepKey) keys.current.delete(slot);
          // A replay is answered before the market's state is checked, so a closed market here means the
          // earlier try never filled.
          const closed = refused.result.code === 'market_not_open' || refused.result.code === 'market_closed';
          out.push({
            ok: false,
            text: `${label}: ${closed ? 'its market closed before this order filled; nothing was spent.' : refused.result.text}`,
          });
        }
      } catch {
        lost.push(leg.marketId);
        hold();
        out.push({
          ok: false,
          text: `${label}: network error. It may or may not have gone through; check your trades, or press Bet again (it can't fill twice).`,
        });
      }
    }
    // The legs that filled are gone, so Bet again places only the rest and never sells twice (#78).
    setStages((all) => afterPlacing(all, filled));
    setUnresolved((u) => new Set([...[...u].filter((x) => !resolved.includes(x)), ...lost]));
    setNotes(out);
    setBusy(false);
    if (filled.length > 0) {
      onFilled();
      router.refresh(); // the balance in the header
    }
  }

  const sel = selected && (stageOf(selected.id) ?? null);
  const side = sel?.side ?? 'yes';
  const selP = selected ? yesOf(selected) : 0;
  const selQ = selected && sel ? stagedPrice(selP, curveOf(selected), sel) : null;
  const selShares = selected && sel ? stagedShares(selP, curveOf(selected), sel) : null;
  // The sale a drag stages before the leg typed or shown, as shares (#78).
  const selSold = selected && sel?.before ? stagedShares(selP, curveOf(selected), sel.before) : null;
  const overSell =
    selected &&
    sel &&
    sel.amountMicro < 0 &&
    selShares !== null &&
    BigInt(Math.floor(-selShares)) > held(selected, sel.side);

  const timelineControls = limitMode ? (
    <TimelineLimitOrders
      markets={open}
      beliefs={limitBeliefs}
      defaultAmountMicro={lastAmount}
      onAmount={(id, amountMicro) => {
        const b = limitBeliefs.get(id);
        if (b) setLimitBelief(id, sizeTo(b, amountMicro));
        setLastAmount(amountMicro);
      }}
      onRemove={(id) => setLimitBelief(id, null)}
      onPlaced={(ids) => setLimitBeliefs((all) => new Map([...all].filter(([id]) => !ids.includes(id))))}
      pickedId={pickedId}
      onPick={onPick}
      colorOf={colorOf}
      signedIn={signedIn}
      onFilled={onFilled}
    />
  ) : (
    <div className="flex flex-1 flex-col p-4 font-sans text-sm">
      <div className="text-[11px] tracking-wider text-muted uppercase">Selected market</div>
      {selected ? (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <span className="font-mono text-[17px]">{shortDate(selected.dueAt)}</span>
            <SegmentedControl
              disabled={busy || unresolved.has(selected.id)}
              value={side}
              onValueChange={(v) => {
                if (sel) setStage(selected.id, { side: v, amountMicro: sel.amountMicro });
                else setStage(selected.id, { side: v, amountMicro: 0 });
              }}
              options={[
                {
                  value: 'yes',
                  label: 'Yes',
                  selectedClassName: 'data-[state=on]:border-up data-[state=on]:bg-up',
                },
                {
                  value: 'no',
                  label: 'No',
                  selectedClassName: 'data-[state=on]:border-down data-[state=on]:bg-down',
                },
              ]}
              aria-label="Yes or No"
            />
            <label className="ml-auto flex items-center gap-1.5 border border-rule-strong px-2 focus-within:border-ink">
              <span className="sr-only">Amount (+ buys, − sells)</span>
              <Input
                disabled={busy || unresolved.has(selected.id)}
                inputMode="decimal"
                value={draft ?? (sel && sel.amountMicro !== 0 ? amountText(sel.amountMicro) : '')}
                placeholder="+0"
                onChange={(e) => {
                  setDraft(e.target.value);
                  const v = parseAmount(e.target.value);
                  setStage(selected.id, v === null ? null : { side, amountMicro: v });
                }}
                onBlur={() => setDraft(null)}
                className="w-20 border-0 px-0 py-1 font-mono focus:outline-none"
              />
              <span className="font-mono text-muted">{CURRENCY}</span>
            </label>
          </div>
          <div className="mt-2 text-xs text-muted">
            {sel && sel.amountMicro !== 0 ? (
              selQ === null ? (
                <span className="text-down">{stageProblem(selP, curveOf(selected), sel)}</span>
              ) : (
                <>
                  {pct(shownOf(selected))} → {pct(selQ)} ·{' '}
                  {sel.before &&
                    selSold !== null &&
                    `sells ${money(BigInt(Math.floor(-selSold)), 0)} of ${sel.before.side.toUpperCase()} shares first, then `}
                  {sel.amountMicro > 0 && selShares !== null
                    ? `pays ${money(BigInt(Math.floor(selShares)), 0)} if ${side === 'yes' ? 'solved' : 'not solved'} by then`
                    : `sells ${money(BigInt(Math.floor(-(selShares ?? 0))), 0)} of ${side.toUpperCase()} shares`}
                  {overSell && <span className="text-down"> — more than you hold</span>}
                </>
              )
            ) : (
              <>YES at {pct(shownOf(selected))}. Drag its dot to your belief, or type an amount: + buys, − sells.</>
            )}
          </div>
        </>
      ) : (
        <p className="mt-2 text-xs text-muted">Click a market’s dot, or drag anywhere in the plot.</p>
      )}

      <div className="mt-4 border-t border-rule-soft pt-3 text-[11px] tracking-wider text-muted uppercase">
        Staged trades
      </div>
      {staged.length === 0 ? (
        <p className="mt-2 text-xs text-faint">None yet.</p>
      ) : (
        <ul className="mt-1">
          {/* A row per order: a stage that sells first shows its sale above its buy (#78). */}
          {staged
            .flatMap((s) => legsOf(s).map((leg, i) => ({ s, leg, i })))
            .map(({ s, leg, i }) => {
              const m = markets.find((x) => x.id === s.marketId)!;
              const closed = m.status !== 'open' || !!m.pause;
              return (
                <li
                  key={`${s.marketId}:${i}`}
                  className={cn(
                    'relative grid grid-cols-[4.5rem_2.5rem_1fr_auto] items-center gap-2 px-2 py-1 font-mono text-[13px] hover:bg-highlight',
                    s.marketId === pickedId && 'bg-highlight',
                  )}
                >
                  {/* Covers the whole row: a click anywhere on it picks the market (#78). */}
                  <button
                    type="button"
                    className="cursor-pointer text-left after:absolute after:inset-0"
                    onClick={() => onPick(s.marketId)}
                  >
                    {amountText(leg.amountMicro)}
                  </button>
                  <span className={leg.side === 'yes' ? 'text-up' : 'text-down'}>
                    {leg.side === 'yes' ? 'Yes' : 'No'}
                    {unresolved.has(s.marketId) && (
                      <Tip content="No answer came for this order: press Bet to find out whether it filled. It can't fill twice.">
                        <span tabIndex={0} className="relative z-10 ml-1 font-sans text-[11px] text-muted">
                          ?
                        </span>
                      </Tip>
                    )}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span aria-hidden="true" className="size-2 rounded-full" style={{ background: colorOf(m.id) }} />
                    {shortDate(m.dueAt)}
                    {closed && (
                      <Tip content="Its market has closed. Press Bet to find out whether this order filled before it did.">
                        <span tabIndex={0} className="relative z-10 font-sans text-[11px] text-muted">
                          market closed
                        </span>
                      </Tip>
                    )}
                  </span>
                  {unresolved.has(s.marketId) ? (
                    // Disabled, so it gets no pointer events: the hint sits on a span around it.
                    <Tip content="No answer came for this order yet: press Bet to find out whether it filled">
                      <span className="relative z-10 inline-flex">
                        <button
                          type="button"
                          disabled={busy || unresolved.has(s.marketId)}
                          aria-label={`Remove the trade on ${shortDate(m.dueAt)}`}
                          onClick={() => setStage(s.marketId, null)}
                          className="relative z-10 cursor-pointer text-faint hover:text-ink"
                        >
                          <X aria-hidden="true" className="size-3.5" />
                        </button>
                      </span>
                    </Tip>
                  ) : (
                    <button
                      type="button"
                      disabled={busy || unresolved.has(s.marketId)}
                      aria-label={`Remove the trade on ${shortDate(m.dueAt)}`}
                      onClick={() => setStage(s.marketId, null)}
                      className="relative z-10 cursor-pointer text-faint hover:text-ink"
                    >
                      <X aria-hidden="true" className="size-3.5" />
                    </button>
                  )}
                </li>
              );
            })}
        </ul>
      )}

      <div className="mt-auto pt-4">
        <p className="flex items-center gap-1.5 border border-[#e8d9b0] bg-[#fdf6e3] px-2.5 py-1.5 text-xs text-[#7a5b12]">
          <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
          User content — read the full source first.
        </p>
        <div className="mt-3 flex items-center gap-4">
          {selected && <MarketContract market={selected} />}
          <span className="ml-auto font-mono text-[13px] whitespace-nowrap">
            {salesMicro > 0
              ? `buys ${money(BigInt(Math.round(buysMicro)), 0)} · sales ${money(BigInt(Math.round(salesMicro)), 0)}`
              : `total ${money(BigInt(Math.round(buysMicro)), 0)}`}
          </span>
          {signedIn ? (
            <Button
              type="button"
              size="md"
              className="px-6"
              disabled={busy || staged.length === 0}
              aria-describedby={blocked ? 'bet-blocked' : undefined}
              onClick={place}
            >
              {busy ? 'Placing…' : 'Bet'}
            </Button>
          ) : (
            <Button asChild size="md" className="px-4">
              <SignInLink params={carry}>Sign in</SignInLink>
            </Button>
          )}
        </div>
        {blocked && (
          <p id="bet-blocked" className="mt-1.5 text-right text-xs text-muted">
            {blocked}
          </p>
        )}
        {staged.length > 1 && (
          <p className="mt-1.5 text-right text-[11px] text-faint">{boundNote(staged.flatMap(legsOf))}</p>
        )}
        {notes.map((n, i) => (
          <Note key={i} ok={n.ok}>
            {n.text}
          </Note>
        ))}
        {!signedIn && (
          <p className="mt-2 text-right text-xs text-muted">
            New here?{' '}
            <SignInLink page="/sign-up" params={carry} className="underline">
              Sign up
            </SignInLink>{' '}
            for play money.
          </p>
        )}
      </div>
    </div>
  );

  return (
    <section aria-label="Trading widget" className="border border-rule bg-card">
      <div className="grid lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="border-rule p-4 max-lg:border-b lg:border-r">
          {open.length === 0 ? (
            // A market that closed can still have an unanswered stage for Bet to resolve.
            <p className="py-10 text-center font-sans text-sm text-muted">No market is open any more.</p>
          ) : (
            <BeliefPlot
              markets={open}
              beliefs={beliefs}
              starts={starts}
              colorOf={colorOf}
              pickedId={selected?.id ?? null}
              focusId={focusId}
              onHover={onHover}
              now={now}
              range={range}
              staged={new Set(limitMode ? limitBeliefs.keys() : stages.map((s) => s.marketId))}
              onDrag={(m, q) => {
                if (m.id !== pickedId) onPick(m.id);
                if (limitMode) {
                  // A limit order needs a book: an LMSR market is picked, never moved (#219).
                  if (!hasBook(m)) return;
                  // The dot is the limit price, on the book's tick; the size stays what it was (#219's sign-off).
                  setLimitBelief(m.id, dragTo(limitBeliefs.get(m.id), q, lastAmount));
                  return;
                }
                if (busy || unresolved.has(m.id)) return;
                setDraft(null);
                // From the market price; against shares held, those are sold first (#78).
                setStage(m.id, stageForTarget(yesOf(m), curveOf(m), heldOf(m, 'yes'), heldOf(m, 'no'), q));
              }}
            />
          )}
          {incoherent(beliefs) && (
            <p className="mt-2 font-sans text-xs text-subtle">
              Your belief falls with a later date somewhere: a proof can’t be less likely by a later date. Each market
              is traded on its own, so it can be staged, but it is a bet against yourself.
            </p>
          )}
        </div>
        <div className="flex min-w-0 flex-col">{timelineControls}</div>
      </div>
    </section>
  );
}

/**
 * The widget's plot: x from today to the last due date, y the probability.
 * Each market has a dashed vertical line at its due date, labelled at the
 * top; the dashed line joins the market prices, the solid one the beliefs,
 * and a bar from where each belief starts (the market price) to where it is
 * shows each staged move (green up, red down).
 */
export function BeliefPlot({
  markets,
  beliefs,
  starts,
  colorOf,
  pickedId,
  focusId,
  onHover,
  onDrag,
  onRelease,
  onCancel,
  onBeliefKey,
  limitMarker,
  onLimitDrag,
  activeBelief,
  now,
  range,
  staged,
}: {
  markets: MarketJson[];
  beliefs: number[];
  /** Where each belief starts: the market price (#78). */
  starts: number[];
  colorOf: (id: string) => string;
  pickedId: string | null;
  focusId: string | null;
  onHover: (id: string | null) => void;
  onDrag: (m: MarketJson, q: number) => void;
  onRelease?: (m: MarketJson, q: number) => void;
  onCancel?: () => void;
  onBeliefKey?: (m: MarketJson, q: number) => void;
  limitMarker?: { marketId: string; probability: number };
  onLimitDrag?: (q: number) => void;
  activeBelief?: { marketId: string; label: string };
  /** The part of the timeline shown (zoomed on the Prediction tab); all of it when left out. */
  range?: [number, number] | null;
  now: number;
  /** Markets with a stage, to point at those zoomed out of view. */
  staged: Set<string>;
}) {
  const [ref, width] = useWidth<HTMLDivElement>(520);
  const height = 260;
  const pad = { l: 38, r: 14, t: 34, b: 24 };
  const dues = markets.map((m) => Date.parse(m.dueAt));
  const t1 = Math.max(...dues);
  const span = Math.max(t1 - now, 1);
  const [a, b] = range ?? [now, t1 + span * 0.04];
  const tEnd = b;
  const x = (t: number) => pad.l + ((t - a) / Math.max(b - a, 1)) * (width - pad.l - pad.r);
  // Zoomed: only the markets in view can be dragged; staged ones out of view are pointed at from the edge.
  const inView = (i: number) => dues[i] >= a && dues[i] <= b;
  const outLeft = markets.filter((m, i) => dues[i] < a && staged.has(m.id)).length;
  const outRight = markets.filter((m, i) => dues[i] > b && staged.has(m.id)).length;
  const y = (p: number) => pad.t + (1 - p) * (height - pad.t - pad.b);
  const pOf = (py: number) => Math.min(0.99, Math.max(0.01, 1 - (py - pad.t) / (height - pad.t - pad.b)));
  const drag = useRef<{ market: MarketJson; kind: 'belief' | 'limit'; pointer: number } | null>(null);
  const clipId = useId();

  const toSvg = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { px: ((e.clientX - r.left) / r.width) * width, py: ((e.clientY - r.top) / r.height) * height };
  };
  const nearest = (px: number): MarketJson | null =>
    markets.reduce<MarketJson | null>(
      (best, m, i) =>
        inView(i) && (!best || Math.abs(x(dues[i]) - px) < Math.abs(x(Date.parse(best.dueAt)) - px)) ? m : best,
      null,
    );

  // Month ticks, none so close to "today" that the labels would collide.
  const ticks = monthTicks(a, tEnd).filter((t) => x(t) - pad.l > 44);
  const marketLine = markets.map((m, i) => `${i ? 'L' : 'M'}${x(dues[i])},${y(starts[i])}`).join('');
  const beliefLine = markets.map((m, i) => `${i ? 'L' : 'M'}${x(dues[i])},${y(beliefs[i])}`).join('');

  return (
    <div ref={ref}>
      <div className="mb-1 flex gap-5 font-sans text-xs text-subtle">
        <span className="flex items-center gap-1.5">
          <span className="inline-block h-0.5 w-5 bg-accent" /> your belief
        </span>
        <span className="flex items-center gap-1.5">
          <span className="inline-block w-5 border-t-2 border-dashed border-faint" /> market
        </span>
        {limitMarker && (
          <span className="flex items-center gap-1.5">
            <span className="size-2 rotate-45 border border-ink bg-card" /> limit price
          </span>
        )}
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        role="img"
        aria-label={`Your belief against the market: drag to set the probability of a proof by each due date.${
          onBeliefKey ? ' Use Up and Down to change the selected date’s belief.' : ''
        }`}
        tabIndex={onBeliefKey ? 0 : undefined}
        className="block cursor-ns-resize touch-none select-none"
        onKeyDown={(e) => {
          if (!onBeliefKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
          const i = markets.findIndex((market) => market.id === pickedId);
          if (i < 0 || !inView(i)) return;
          e.preventDefault();
          const delta = e.key === 'ArrowUp' ? 0.01 : -0.01;
          onBeliefKey(markets[i], Math.min(0.99, Math.max(0.01, Math.round((beliefs[i] + delta) * 100) / 100)));
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || drag.current) return;
          const { px, py } = toSvg(e);
          const isLimit = e.target instanceof Element && Boolean(e.target.closest('[data-limit-marker]'));
          const m = isLimit ? markets.find((row) => row.id === limitMarker?.marketId) : nearest(px);
          if (!m) return;
          drag.current = { market: m, kind: isLimit ? 'limit' : 'belief', pointer: e.pointerId };
          e.currentTarget.setPointerCapture(e.pointerId);
          // A marker can be grabbed off-center without changing the order until it moves.
          if (!isLimit) onDrag(m, pOf(py));
        }}
        onPointerMove={(e) => {
          const { px, py } = toSvg(e);
          const active = drag.current;
          if (!active) onHover(nearest(px)?.id ?? null);
          else if (active.pointer === e.pointerId) {
            if (active.kind === 'limit') onLimitDrag?.(pOf(py));
            else onDrag(active.market, pOf(py));
          }
        }}
        onPointerUp={(e) => {
          const active = drag.current;
          if (!active || active.pointer !== e.pointerId) return;
          drag.current = null;
          if (active.kind === 'belief') onRelease?.(active.market, pOf(toSvg(e).py));
        }}
        onLostPointerCapture={(e) => {
          if (drag.current?.pointer !== e.pointerId) return;
          drag.current = null;
          onCancel?.();
        }}
        onPointerLeave={() => !drag.current && onHover(null)}
      >
        {[0, 0.5, 1].map((v) => (
          <g key={v}>
            <line
              x1={pad.l}
              x2={width - pad.r}
              y1={y(v)}
              y2={y(v)}
              strokeDasharray={v === 0.5 ? '3 3' : undefined}
              className={v === 0.5 ? 'stroke-rule' : 'stroke-rule-soft'}
            />
            <text x={pad.l - 8} y={y(v) + 3} textAnchor="end" className="fill-muted font-mono text-[10px]">
              {Math.round(v * 100)}%
            </text>
          </g>
        ))}
        {ticks.map((t) => (
          <g key={t}>
            <line x1={x(t)} x2={x(t)} y1={pad.t} y2={y(0)} className="stroke-rule-soft" />
            <text x={x(t)} y={height - 6} textAnchor="middle" className="fill-faint font-mono text-[10px]">
              {monthLabel(t)}
            </text>
          </g>
        ))}
        <text x={pad.l} y={height - 6} className="fill-muted font-mono text-[10px]">
          {range && range[0] > now + 60_000 ? shortDate(a).slice(0, 5) : 'now'}
        </text>
        <defs>
          <clipPath id={clipId}>
            <rect x={pad.l - 8} y={0} width={width - pad.l - pad.r + 16} height={height} />
          </clipPath>
        </defs>
        {/* Staged bets zoomed out of view (#77). */}
        {outLeft > 0 && (
          <text x={pad.l + 2} y={pad.t + 14} className="fill-accent font-sans text-[11px] font-semibold">
            ◀ {outLeft} staged
          </text>
        )}
        {outRight > 0 && (
          <text
            x={width - pad.r - 2}
            y={pad.t + 14}
            textAnchor="end"
            className="fill-accent font-sans text-[11px] font-semibold"
          >
            {outRight} staged ▶
          </text>
        )}
        <g clipPath={`url(#${clipId})`}>
          {markets.map((m, i) => {
            const strong = m.id === pickedId || m.id === focusId;
            return (
              <g key={m.id}>
                <line
                  x1={x(dues[i])}
                  x2={x(dues[i])}
                  y1={pad.t - 6}
                  y2={y(0)}
                  strokeDasharray="3 3"
                  stroke={colorOf(m.id)}
                  strokeOpacity={strong ? 0.9 : 0.4}
                />
                <text
                  x={x(dues[i])}
                  y={pad.t - 12}
                  textAnchor="middle"
                  className={cn('font-mono text-[10px]', strong ? 'font-bold' : '')}
                  fill={strong ? colorOf(m.id) : 'var(--color-muted)'}
                >
                  {shortDate(m.dueAt).slice(0, 5)}
                </text>
              </g>
            );
          })}
          <path d={marketLine} fill="none" strokeDasharray="5 4" strokeWidth={1.25} className="stroke-faint" />
          {markets.map((m, i) => {
            // From the market price to where the belief is dragged (#78).
            const p = starts[i];
            const q = beliefs[i];
            if (Math.abs(q - p) < 0.002) return null;
            return (
              <line
                key={m.id}
                x1={x(dues[i])}
                x2={x(dues[i])}
                y1={y(p)}
                y2={y(q)}
                strokeWidth={6}
                strokeOpacity={0.3}
                className={q > p ? 'stroke-up' : 'stroke-down'}
              />
            );
          })}
          <path d={beliefLine} fill="none" strokeWidth={2} className="stroke-accent" />
          {markets.map((m, i) => (
            <g key={m.id}>
              <circle cx={x(dues[i])} cy={y(starts[i])} r={2.5} className="fill-faint" />
              <circle
                cx={x(dues[i])}
                cy={y(beliefs[i])}
                r={m.id === pickedId ? 6.5 : m.id === focusId ? 6 : 4.5}
                strokeWidth={m.id === pickedId ? 2.5 : 1.5}
                className={m.id === pickedId ? 'fill-card stroke-accent' : 'fill-accent stroke-card'}
              />
            </g>
          ))}
          {limitMarker &&
            markets.map((m, i) => {
              if (m.id !== limitMarker.marketId || !inView(i)) return null;
              const cx = x(dues[i]) + (x(dues[i]) > width / 2 ? -13 : 13);
              const cy = y(limitMarker.probability);
              return (
                <g key={m.id} data-limit-marker>
                  <rect
                    x={cx - 6}
                    y={cy - 6}
                    width={12}
                    height={12}
                    transform={`rotate(45 ${cx} ${cy})`}
                    strokeWidth={2}
                    className="fill-card stroke-ink"
                  />
                  <rect
                    x={cx - 8}
                    y={cy - 8}
                    width={16}
                    height={16}
                    transform={`rotate(45 ${cx} ${cy})`}
                    fill="transparent"
                  />
                </g>
              );
            })}
        </g>
        {activeBelief &&
          markets.map((m, i) => {
            if (m.id !== activeBelief.marketId || !inView(i)) return null;
            const onLeft = x(dues[i]) > width / 2;
            return (
              <text
                key={m.id}
                x={x(dues[i]) + (onLeft ? -12 : 12)}
                y={y(beliefs[i]) - 9}
                textAnchor={onLeft ? 'end' : 'start'}
                paintOrder="stroke"
                strokeWidth={4}
                className="pointer-events-none stroke-card fill-ink font-mono text-[11px]"
              >
                {activeBelief.label}
              </text>
            );
          })}
      </svg>
    </div>
  );
}

/** First days of months between `a` and `b`, at most five, evenly thinned. */
function monthTicks(a: number, b: number): number[] {
  const out: number[] = [];
  const d = new Date(a);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  while (t < b) {
    out.push(t);
    const n = new Date(t);
    t = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1);
  }
  const step = Math.ceil(out.length / 5);
  return out.filter((_, i) => i % step === 0);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "May 27": a month tick, UTC. */
function monthLabel(t: number): string {
  const d = new Date(t);
  return `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCFullYear() % 100).padStart(2, '0')}`;
}
