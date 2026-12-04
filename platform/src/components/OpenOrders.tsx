'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { cancelLimitOrder, listOpenOrders, routeMissing, type MyLimitOrderJson } from '@/lib/orders-client';
import {
  cancelledText,
  filledPercent,
  filledText,
  holdsText,
  levelText,
  orderTitle,
  pagePath,
  refusalText,
  settledText,
  stateText,
} from '@/lib/orders-ui';
import { shares as sharesText } from '@/lib/format';
import { MESSAGES } from './orders';
import { OUTCOME } from './outcome';
import { BoxHeading, Button, cn, EmptyState, SectionHeading } from './ui';

/** How often the list is read again while the page is open and visible. */
const POLL_MS = 10_000;

/**
 * The viewer's own open limit orders (issue #219): what each one is (level, side, shares), how far it is filled, what
 * it has already paid or taken, what it still holds, and a Cancel button. One list for a problem's page, under the trade
 * box, and for the portfolio, across markets. One column of cards, made for a phone: the Cancel button is 44 px tall.
 *
 * It reads `GET /me/limit-orders` itself, again every few seconds and when `version` changes (the page bumps it when
 * the viewer trades), and cancelling takes the order out of the list at once, refreshes the page's balance and positions
 * (`onChanged`, and the navbar's balance through the router) and says what came back in a live region.
 */
export function OpenOrders({
  marketIds,
  version = 0,
  onChanged,
  naming = null,
  framed = false,
  hideWhenEmpty = false,
  headingHidden = false,
}: {
  /** Only the orders in these markets (a problem's); all of the viewer's orders when left out. */
  marketIds?: string[];
  /** Read the list again when this changes. */
  version?: number;
  /** After an order is cancelled: the page refreshes what it shows of the balance and the positions. */
  onChanged?: () => void;
  /** What names an order's market in its row: its label ("by 31 Jan 2027"), or its problem as well; nothing for one market. */
  naming?: 'market' | 'problem' | null;
  /** In a box of its own, under the trade box; otherwise a section of the page. */
  framed?: boolean;
  /** Show nothing while the viewer has no open orders (the portfolio: most people never place one). */
  hideWhenEmpty?: boolean;
  /** A tab already says "Open orders": keep the heading for screen readers only. */
  headingHidden?: boolean;
}) {
  const router = useRouter();
  const headingId = useId();
  const focusRef = useRef<HTMLDivElement>(null);
  const [orders, setOrders] = useState<MyLimitOrderJson[] | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const marketKey = marketIds?.join(',') ?? null;

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const ids = marketKey === null ? [undefined] : marketKey.split(',').filter(Boolean);
      try {
        const results = await Promise.all(ids.map((marketId) => listOpenOrders({ marketId }, signal)));
        const items: MyLimitOrderJson[] = [];
        for (const r of results) {
          // A server without the route has no orders; any other failure keeps what the list showed.
          if (!r.ok) {
            if (routeMissing(r)) continue;
            return;
          }
          items.push(...r.value);
        }
        items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        setOrders(items);
      } catch {
        // Aborted: the page moved on.
      }
    },
    [marketKey],
  );

  useEffect(() => {
    const ctl = new AbortController();
    // Reads the server and sets state when the answer is in, not synchronously.
    void load(ctl.signal); // eslint-disable-line react-hooks/set-state-in-effect
    return () => ctl.abort();
  }, [load, version]);
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && void load(), POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  async function cancel(order: MyLimitOrderJson) {
    if (cancelling) return;
    setCancelling(order.id);
    setNote(null);
    const r = await cancelLimitOrder(order.id);
    if (r.ok) {
      setOrders((list) => list?.filter((o) => o.id !== order.id) ?? null);
      setNote({ ok: true, text: cancelledText(order) });
      // The row the focus was on is gone: keep it in the section, on its heading.
      focusRef.current?.focus();
      onChanged?.();
      router.refresh(); // the balance in the navbar
    } else {
      setNote({ ok: false, text: refusalText(r, MESSAGES) });
      // Filled or gone meanwhile: the list is out of date.
      if (r.code === 'order_not_open' || r.code === 'not_found') void load();
    }
    setCancelling(null);
  }

  if (orders === null || (orders.length === 0 && hideWhenEmpty && !note)) {
    // Still reading, or nothing to show.
    return hideWhenEmpty ? null : (
      <section aria-labelledby={headingId} className={cn('font-sans', framed && 'border border-rule bg-card p-4')}>
        <Heading id={headingId} framed={framed} hidden={headingHidden} />
        <p className="text-[13px] text-muted">Loading…</p>
      </section>
    );
  }

  return (
    <section
      aria-labelledby={headingId}
      className={cn('font-sans', framed && 'border border-rule bg-card p-4')}
      data-testid="open-orders"
    >
      <div ref={focusRef} tabIndex={-1} className="outline-none">
        <Heading id={headingId} framed={framed} hidden={headingHidden} />
      </div>
      {orders.length === 0 ? (
        <EmptyState className="py-3 text-[13px]">
          No open orders. A limit order waits here until it fills or you cancel it.
        </EmptyState>
      ) : (
        <ul className="divide-y divide-rule border-y border-rule">
          {orders.map((o) => (
            <OrderRow key={o.id} order={o} naming={naming} busy={cancelling === o.id} onCancel={() => cancel(o)} />
          ))}
        </ul>
      )}
      {/* What cancelling did, read out when it arrives. */}
      <div aria-live="polite" aria-atomic="true">
        {note && (
          <p className={cn('mt-2 text-[13px]', note.ok ? 'text-up' : 'text-down')} data-testid="orders-note">
            {note.text}
          </p>
        )}
      </div>
    </section>
  );
}

function Heading({ id, framed, hidden }: { id: string; framed: boolean; hidden: boolean }) {
  return framed ? (
    <BoxHeading id={id}>Open orders</BoxHeading>
  ) : (
    <SectionHeading id={id} className={hidden ? 'sr-only' : 'mb-1'}>
      Open orders
    </SectionHeading>
  );
}

/** One order of the list: what it is, how far it is filled, what it holds, and Cancel. */
export function OrderRow({
  order: o,
  naming,
  busy,
  onCancel,
}: {
  order: MyLimitOrderJson;
  naming: 'market' | 'problem' | null;
  busy: boolean;
  onCancel: () => void;
}) {
  const settled = settledText(o);
  const holds = holdsText(o);
  const percent = filledPercent(o);
  return (
    <li className="py-3" data-testid="open-order">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[15px]">
            <span className="font-medium">{o.side === 'buy' ? 'Buy' : 'Sell'}</span> {sharesText(o.sharesMicro, 2)}{' '}
            <span className={cn('font-medium', OUTCOME[o.outcome].text)}>{o.outcome.toUpperCase()}</span> at{' '}
            <span className="font-mono">{levelText(o.limitLevel)}</span>
          </div>
          {naming && (
            <div className="truncate text-[13px] text-muted">
              <a href={pagePath(o.marketUrl)} className="hover:text-ink hover:underline">
                {naming === 'problem' && o.problemTitle ? `${o.problemTitle} · ${o.marketLabel}` : o.marketLabel}
              </a>
            </div>
          )}
          <div className="mt-0.5 text-[13px] text-muted">
            {stateText(o)} · {filledText(o)}
          </div>
        </div>
        <Button
          type="button"
          variant="subtle"
          size="sm"
          aria-disabled={busy}
          aria-label={`Cancel: ${orderTitle(o)}`}
          onClick={() => !busy && onCancel()}
          className="min-h-11 shrink-0 px-4 aria-disabled:cursor-default aria-disabled:opacity-50"
        >
          {busy ? 'Cancelling…' : 'Cancel'}
        </Button>
      </div>
      {/* The bar repeats "Filled 10 of 25" for the eye. */}
      <div className="mt-2 h-1 bg-rule-soft" aria-hidden="true">
        <div className="h-full bg-ink" style={{ width: `${percent}%` }} />
      </div>
      {(settled || holds) && (
        <p className="mt-1.5 text-[13px] text-subtle">{[settled, holds].filter(Boolean).join(' · ')}</p>
      )}
    </li>
  );
}
