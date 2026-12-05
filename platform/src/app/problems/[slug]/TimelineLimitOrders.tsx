'use client';

import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { shortDate } from '@/components/cards/useWidth';
import type { MarketJson } from '@/components/market-types';
import { SignInLink } from '@/components/SignInLink';
import { Button, cn, Input } from '@/components/ui';
import { CURRENCY, money, shares as sharesText } from '@/lib/format';
import { getBook, placeLimitOrder } from '@/lib/orders-client';
import { hasBook, levelText, placedText, refusalText } from '@/lib/orders-ui';
import { parseAmount } from '@/lib/staging';
import { keyFor, planOrders, requestOf, touchOf, type Touch } from '@/lib/timeline-limit';

/** A belief on one market from the Limit tab's timeline: the YES price dragged to, and the amount to spend on it. */
export interface LimitBelief {
  q: number;
  amountMicro: number;
}

/** What placing did on one market: placed (resting), filled now (all or part), refused, or no answer. */
interface Outcome {
  marketId: string;
  kind: 'placed' | 'filled' | 'refused' | 'unknown';
  text: string;
}

/** Amounts as the widget types them: "+12.5". */
function amountText(micro: number): string {
  const v = micro / 1e6;
  return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0$/, '');
}

/**
 * The right side of "Estimate the timeline" opened from the Limit tab (issue #219): the beliefs dragged on the plot as
 * limit orders at the believed prices (`lib/timeline-limit.ts`), one per book market. It reads each book market's book
 * for its best bid and ask, previews every order with what it holds, and places them one by one, each with its own
 * idempotency key, kept for a retry until an answer came. LMSR markets take no limit order and are left out.
 */
export function TimelineLimitOrders({
  markets,
  beliefs,
  defaultAmountMicro,
  onAmount,
  onRemove,
  onPlaced,
  pickedId,
  onPick,
  colorOf,
  signedIn,
  onFilled,
}: {
  /** The problem's open markets. */
  markets: MarketJson[];
  beliefs: ReadonlyMap<string, LimitBelief>;
  /** The size a market without its own starts with: the last amount typed (#219). */
  defaultAmountMicro: number;
  /** A size typed for a market: it changes the order's shares and hold, never its price. */
  onAmount: (marketId: string, amountMicro: number) => void;
  onRemove: (marketId: string) => void;
  /** The markets whose order got an answer that it was placed: their belief is done. */
  onPlaced: (marketIds: string[]) => void;
  pickedId: string | null;
  onPick: (id: string) => void;
  colorOf: (id: string) => string;
  signedIn: boolean;
  onFilled: () => void;
}) {
  const [touches, setTouches] = useState<Map<string, Touch>>(new Map());
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Outcome[]>([]);
  const [draft, setDraft] = useState<string | null>(null);
  // Each market's order in flight and its key: the same key while the order is the same, so a retry is not a second order.
  const keys = useRef(new Map<string, { signature: string; key: string }>());

  const books = markets.filter(hasBook);
  const bookIds = books.map((m) => m.id).join(',');
  // The best bid and ask of every book market, read again after placing.
  useEffect(() => {
    const ctrl = new AbortController();
    const ids = bookIds.split(',').filter(Boolean);
    Promise.all(ids.map((id) => getBook(id, ctrl.signal).then((r) => [id, r] as const)))
      .then((all) => {
        const next = new Map<string, Touch>();
        for (const [id, r] of all) if (r.ok) next.set(id, touchOf(r.value));
        setTouches(next);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [bookIds, version]);

  const { rows, left, totalHoldMicro } = planOrders(markets, beliefs, touches);
  const orders = rows.flatMap((r) => ('order' in r.plan ? [{ marketId: r.marketId, order: r.plan.order }] : []));
  const selected = markets.find((m) => m.id === pickedId) ?? null;
  const selBelief = selected ? beliefs.get(selected.id) : undefined;
  const lmsrOnly = books.length === 0;

  async function place() {
    setBusy(true);
    const out: Outcome[] = [];
    const placed: string[] = [];
    for (const { marketId, order } of orders) {
      const key = keyFor(keys.current, marketId, order, () => crypto.randomUUID());
      const r = await placeLimitOrder(marketId, requestOf(order), key);
      if (r.ok) {
        keys.current.delete(marketId);
        placed.push(marketId);
        const status = r.value.order.status;
        const filled = BigInt(r.value.order.filledMicro) > 0n;
        out.push({ marketId, kind: filled || status === 'filled' ? 'filled' : 'placed', text: placedText(r.value) });
      } else if (r.status === 0) {
        // No answer: the key stays, so Place again asks for the same order and learns whether it went through.
        out.push({ marketId, kind: 'unknown', text: refusalText(r) });
      } else {
        keys.current.delete(marketId);
        out.push({ marketId, kind: 'refused', text: refusalText(r) });
      }
    }
    setResults(out);
    setBusy(false);
    if (placed.length > 0) {
      onPlaced(placed);
      onFilled();
    }
    setVersion((v) => v + 1);
  }

  const dateOf = (id: string) => {
    const m = markets.find((x) => x.id === id);
    return m ? shortDate(m.dueAt) : '';
  };

  return (
    <div className="flex flex-col p-4 font-sans text-sm">
      <div className="text-[11px] tracking-wider text-muted uppercase">Selected market</div>
      {selected ? (
        hasBook(selected) ? (
          <>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <span className="font-mono text-[17px]">{shortDate(selected.dueAt)}</span>
              <label className="ml-auto flex items-center gap-1.5 border border-rule-strong px-2 focus-within:border-ink">
                <span className="sr-only">Amount to spend</span>
                <Input
                  disabled={busy}
                  inputMode="decimal"
                  value={draft ?? amountText(selBelief?.amountMicro ?? defaultAmountMicro)}
                  placeholder="0"
                  onChange={(e) => {
                    setDraft(e.target.value);
                    const v = parseAmount(e.target.value);
                    if (v !== null && v > 0) onAmount(selected.id, v);
                  }}
                  onBlur={() => setDraft(null)}
                  className="w-20 border-0 px-0 py-1 font-mono focus:outline-none"
                />
                <span className="font-mono text-muted">{CURRENCY}</span>
              </label>
            </div>
            <p className="mt-2 text-xs text-muted">
              {selBelief
                ? 'Your price is the dot. The amount is the most the order holds: it buys as many shares as that pays for at your price.'
                : 'Drag its dot to your belief: above the best ask buys YES, below the best bid buys NO, at your price.'}
            </p>
          </>
        ) : (
          <p className="mt-2 text-xs text-muted">This market has no order book, so it takes no limit orders.</p>
        )
      ) : (
        <p className="mt-2 text-xs text-muted">Click a market’s dot, or drag anywhere in the plot.</p>
      )}

      <div className="mt-4 border-t border-rule-soft pt-3 text-[11px] tracking-wider text-muted uppercase">
        Limit orders
      </div>
      {rows.length === 0 ? (
        <p className="mt-2 text-xs text-faint">
          {lmsrOnly ? 'No market of this problem has an order book.' : 'None yet.'}
        </p>
      ) : (
        <ul className="mt-1">
          {rows.map(({ marketId, plan }) => (
            <li
              key={marketId}
              className={cn(
                'relative grid grid-cols-[4.5rem_1fr_auto] items-center gap-2 px-2 py-1 font-mono text-[13px] hover:bg-highlight',
                marketId === pickedId && 'bg-highlight',
              )}
            >
              <button
                type="button"
                className="flex cursor-pointer items-center gap-1.5 text-left after:absolute after:inset-0"
                onClick={() => onPick(marketId)}
              >
                <span aria-hidden="true" className="size-2 rounded-full" style={{ background: colorOf(marketId) }} />
                {dateOf(marketId)}
              </button>
              {'order' in plan ? (
                <span>
                  <span className={plan.order.outcome === 'yes' ? 'text-up' : 'text-down'}>
                    Buy {plan.order.outcome.toUpperCase()}
                  </span>{' '}
                  {sharesText(plan.order.sharesMicro, 2)} at {levelText(plan.order.limitLevel)}
                  <span className="block font-sans text-[11px] text-muted">On hold {money(plan.order.holdMicro)}</span>
                </span>
              ) : (
                <span className="font-sans text-xs text-muted">{plan.none}</span>
              )}
              <button
                type="button"
                disabled={busy}
                aria-label={`Remove the order on ${dateOf(marketId)}`}
                onClick={() => onRemove(marketId)}
                className="relative z-10 cursor-pointer text-faint hover:text-ink"
              >
                <X aria-hidden="true" className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {left > 0 && !lmsrOnly && (
        <p className="mt-2 text-xs text-muted">
          {left === 1 ? '1 market has' : `${left} markets have`} no order book and {left === 1 ? 'is' : 'are'} left out:
          use the Market tab for {left === 1 ? 'it' : 'them'}.
        </p>
      )}

      <div className="mt-auto pt-4">
        <div className="flex items-center gap-4">
          <span className="ml-auto font-mono text-[13px] whitespace-nowrap">on hold {money(totalHoldMicro)}</span>
          {signedIn ? (
            <Button type="button" size="md" className="px-6" disabled={busy || orders.length === 0} onClick={place}>
              {busy ? 'Placing…' : orders.length > 1 ? `Place ${orders.length} orders` : 'Place order'}
            </Button>
          ) : (
            <Button asChild size="md" className="px-4">
              <SignInLink>Sign in</SignInLink>
            </Button>
          )}
        </div>
        <p className="mt-1.5 text-right text-[11px] text-faint">
          Good till cancelled: what crosses the book fills now, the rest stays open at your price.
        </p>
        {results.length > 0 && (
          <ul className="mt-2 space-y-1 text-xs" aria-live="polite">
            {results.map((r) => (
              <li key={r.marketId} className={cn('whitespace-pre-line', r.kind === 'refused' && 'text-down')}>
                <span className="font-mono">{dateOf(r.marketId)}</span>{' '}
                <span className="font-medium">
                  {r.kind === 'placed'
                    ? 'Placed'
                    : r.kind === 'filled'
                      ? 'Filled now'
                      : r.kind === 'refused'
                        ? 'Refused'
                        : 'No answer'}
                  :
                </span>{' '}
                {r.text}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
