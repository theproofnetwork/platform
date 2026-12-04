'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import type { MarketJson, OutcomeLabel, PositionJson } from '@/components/market-types';
import { MESSAGES } from '@/components/orders';
import { OUTCOME } from '@/components/outcome';
import { SignInLink } from '@/components/SignInLink';
import { Button, cn, Fine, SegmentedControl } from '@/components/ui';
import { CURRENCY, money, pct, shares as sharesText } from '@/lib/format';
import {
  getBook,
  LEVELS,
  placeLimitOrder,
  quoteTrade,
  type BookJson,
  type OrderSide,
  type TradeQuoteJson,
} from '@/lib/orders-client';
import {
  addShares,
  checkSize,
  clampLevel,
  crossing,
  levelText,
  placedText,
  portionOf,
  previewOf,
  refusalText,
  startLevel,
  stepLevel,
} from '@/lib/orders-ui';

/**
 * The limit order form of the trade box (issue #219): on a market with a book, a person places an order that waits on
 * the book's levels next to the market maker's own offers, instead of taking the price now. One column, made for a thumb:
 * the controls are 44 px tall, the price is chosen on the levels (a stepper and a slider, never typed), and the
 * order's result is read out by a live region.
 *
 * It holds no money maths: the numbers come from `lib/orders-ui.ts`, the engine's own function (through
 * `lib/orders-client.ts`) and the server's quote. "Fills now, in part, or waits" is read off the book's depth
 * (`GET /markets/{id}/book`), and what the part that fills now costs is a quote of that many shares.
 */

/** The Market | Limit switch, shown on a market with a book. */
export type OrderKind = 'market' | 'limit';

/** What each kind of order does, in one line under the switch. */
const ORDER_KIND_HELP: Record<OrderKind, string> = {
  market: 'Buy or sell now at the prices on offer. A large order pays more per share as it moves the price.',
  limit:
    'Name your price. What is on offer at that price or better fills now; the rest waits on the book until someone trades with it or you cancel. Its credits are held meanwhile.',
};

export function OrderKindSwitch({ kind, onChange }: { kind: OrderKind; onChange: (kind: OrderKind) => void }) {
  return (
    <div className="px-5 pt-4">
      <SegmentedControl
        aria-label="Order type"
        size="lg"
        value={kind}
        onValueChange={onChange}
        options={[
          { value: 'market', label: 'Market', selectedClassName: 'min-h-11' },
          { value: 'limit', label: 'Limit', selectedClassName: 'min-h-11' },
        ]}
      />
      <p className="mt-2 text-xs leading-snug text-subtle">{ORDER_KIND_HELP[kind]}</p>
    </div>
  );
}

const OUTCOMES: OutcomeLabel[] = ['yes', 'no'];

function priceOf(m: MarketJson, outcome: OutcomeLabel): number {
  return m.outcomes.find((o) => o.label === outcome)?.price ?? 0.5;
}

/** A button of the form: 44 px at least, for a thumb. */
const TOUCH = 'min-h-11 min-w-11';

/** How often the book is read again while the form is open. */
const BOOK_POLL_MS = 5_000;

export function LimitOrderForm({
  market,
  side,
  outcome,
  onOutcome,
  signedIn,
  positions,
  quickAdd,
  onPlaced,
}: {
  market: MarketJson;
  /** The trade box's Buy or Sell tab. */
  side: OrderSide;
  /** Yes or No: the trade box's choice, kept when it switches to a limit order. */
  outcome: OutcomeLabel;
  onOutcome: (outcome: OutcomeLabel) => void;
  signedIn: boolean;
  positions: PositionJson[];
  /** The trade box's quick adds, in shares. */
  quickAdd: readonly number[];
  /** After an order is placed: the page refreshes the balance, the positions and the open orders. */
  onPlaced: () => void;
}) {
  const router = useRouter();
  const ids = useId();
  const priceId = `${ids}-price`;
  const sharesId = `${ids}-shares`;
  const problemId = `${ids}-problem`;

  // The price starts on the level nearest the market's, and stays where the person puts it until the outcome changes.
  const [pick, setPick] = useState(() => ({ outcome, level: startLevel(priceOf(market, outcome)) }));
  if (pick.outcome !== outcome) setPick({ outcome, level: startLevel(priceOf(market, outcome)) });
  const level = pick.outcome === outcome ? pick.level : startLevel(priceOf(market, outcome));
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [book, setBook] = useState<BookJson | null>(null);
  const [bookRead, setBookRead] = useState(0);
  const [priced, setPriced] = useState<{ key: string; quote: TradeQuoteJson } | null>(null);
  // One idempotency key per distinct order: a retry of the same order after a network error cannot place it twice.
  const idempotency = useRef<{ order: string; key: string } | null>(null);

  const open = market.status === 'open' && !market.pause;
  const held = BigInt(positions.find((p) => p.marketId === market.id && p.outcome === outcome)?.sharesMicro ?? '0');
  const check = checkSize(text, side, outcome, held);
  const sizeMicro = check.sharesMicro;
  const ready = open && sizeMicro !== null;
  const name = outcome.toUpperCase();

  // The book's depth, read when the form opens, when the market's price moves, every few seconds, and after an order.
  const boardKey = JSON.stringify(market.outcomes);
  useEffect(() => {
    const ctl = new AbortController();
    getBook(market.id, ctl.signal)
      .then((r) => setBook(r.ok && r.value.hasBook ? r.value : null))
      .catch(() => {
        // Aborted: a newer read replaced this one.
      });
    return () => ctl.abort();
  }, [market.id, boardKey, bookRead]);
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && setBookRead((n) => n + 1), BOOK_POLL_MS);
    return () => clearInterval(t);
  }, []);

  // What crosses at once, and what that costs: a quote of that many shares, asked when the size changes.
  const cross = book && sizeMicro !== null ? crossing(book, { outcome, side, level, sizeMicro }) : null;
  const crossMicro = cross && cross.ownYesLevel === null && cross.nowMicro > 0n ? cross.nowMicro : null;
  const quoteKey = crossMicro !== null ? `${outcome}:${side}:${crossMicro}` : null;
  useEffect(() => {
    if (quoteKey === null || crossMicro === null) return;
    const ctl = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const r = await quoteTrade(market.id, outcome, side === 'buy' ? crossMicro : -crossMicro, ctl.signal);
        if (r.ok) setPriced({ key: quoteKey, quote: r.value });
      } catch {
        // Aborted: a newer question replaced this one.
      }
    }, 250);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [quoteKey, boardKey, market.id, outcome, side, crossMicro]);
  const quote = priced !== null && priced.key === quoteKey ? priced.quote : null;
  const preview = sizeMicro !== null ? previewOf({ side, outcome, level, sizeMicro, cross, quote }) : null;

  function setLevel(next: number) {
    setPick({ outcome, level: next });
  }

  async function place() {
    if (busy || !ready || sizeMicro === null) return;
    setBusy(true);
    setNote(null);
    const request = { outcome, side, limitLevel: level, sharesMicro: sizeMicro.toString() };
    const order = `${outcome}:${side}:${level}:${request.sharesMicro}`;
    if (idempotency.current?.order !== order) idempotency.current = { order, key: crypto.randomUUID() };
    const r = await placeLimitOrder(market.id, request, idempotency.current.key);
    if (r.ok) {
      idempotency.current = null;
      setNote({ ok: true, text: placedText(r.value) });
      setText('');
      setBookRead((n) => n + 1);
      onPlaced();
      router.refresh(); // the balance in the navbar
    } else {
      // A network error, a 429 or a 5xx may have come after the order was placed: the retry keeps its key.
      if (!(r.status === 0 || r.status === 429 || r.status >= 500)) idempotency.current = null;
      setNote({ ok: false, text: refusalText(r, MESSAGES) });
      if (r.status === 401) router.refresh();
    }
    setBusy(false);
  }

  return (
    <div className="px-5 pt-4 pb-5">
      <SegmentedControl
        aria-label="Yes or No"
        size="lg"
        className="gap-2"
        value={outcome}
        onValueChange={onOutcome}
        options={OUTCOMES.map((o) => ({
          value: o,
          label: (
            <>
              {o === 'yes' ? 'Yes' : 'No'} <span className="font-mono font-medium">{pct(priceOf(market, o))}</span>
            </>
          ),
          selectedClassName: `min-h-11 ${OUTCOME[o].selected} data-[state=off]:bg-highlight data-[state=off]:text-subtle data-[state=off]:hover:border-rule-strong`,
        }))}
      />

      <div className="mt-5">
        <div className="flex items-baseline justify-between gap-3">
          <label htmlFor={priceId} className="text-[15px]">
            Limit price
          </label>
          <span className="text-[13px] text-muted">
            {name} now {pct(priceOf(market, outcome))}
          </span>
        </div>
        <div className="mt-2 flex items-center gap-2">
          <Button
            type="button"
            variant="subtle"
            size="text"
            aria-label="Lower the price by one level"
            disabled={!open || busy || level <= LEVELS.min}
            onClick={() => setLevel(stepLevel(level, -1))}
            className={cn(TOUCH, 'shrink-0 font-mono text-xl')}
          >
            −
          </Button>
          <output htmlFor={priceId} className="min-w-0 flex-1 text-center font-mono text-[34px] leading-none">
            {levelText(level)}
          </output>
          <Button
            type="button"
            variant="subtle"
            size="text"
            aria-label="Raise the price by one level"
            disabled={!open || busy || level >= LEVELS.max}
            onClick={() => setLevel(stepLevel(level, 1))}
            className={cn(TOUCH, 'shrink-0 font-mono text-xl')}
          >
            +
          </Button>
        </div>
        {/* A native range: its whole 44 px height takes a thumb, and it is one control for keys and screen readers too. */}
        <input
          id={priceId}
          type="range"
          min={LEVELS.min}
          max={LEVELS.max}
          step={1}
          value={level}
          disabled={!open || busy}
          aria-valuetext={levelText(level)}
          onChange={(e) => setLevel(clampLevel(Number(e.target.value)))}
          className="mt-1 block h-11 w-full cursor-pointer accent-ink disabled:cursor-default disabled:opacity-50"
        />
        <div className="flex justify-between font-mono text-[11px] text-faint" aria-hidden="true">
          <span>{levelText(LEVELS.min)}</span>
          <span>{levelText(LEVELS.max)}</span>
        </div>
      </div>

      <label htmlFor={sharesId} className="mt-5 flex items-center justify-between gap-3">
        <span className="text-[15px]">Shares</span>
        <span className="flex min-w-0 items-baseline font-mono text-[34px] leading-none">
          <input
            id={sharesId}
            inputMode="decimal"
            placeholder="0"
            value={text}
            disabled={!open || busy}
            aria-invalid={check.problem ? true : undefined}
            aria-describedby={check.problem ? problemId : undefined}
            onChange={(e) => setText(e.target.value)}
            style={{ width: `${Math.max(1, text.length || 1)}ch` }}
            className="min-w-0 bg-transparent text-right placeholder:text-faint focus:outline-none"
          />
        </span>
      </label>

      <div className="mt-3 flex flex-wrap justify-end gap-1.5">
        {side === 'buy'
          ? quickAdd.map((n) => (
              <Button
                key={n}
                type="button"
                variant="subtle"
                size="sm"
                disabled={!open || busy}
                onClick={() => setText(addShares(text, n))}
                className={cn(TOUCH, 'font-mono text-[13px]')}
              >
                +{n}
              </Button>
            ))
          : (
              [
                ['25%', 4n],
                ['50%', 2n],
                ['Max', 1n],
              ] as const
            ).map(([label, parts]) => (
              <Button
                key={label}
                type="button"
                variant="subtle"
                size="sm"
                disabled={!open || busy || held === 0n}
                onClick={() => setText(portionOf(held, parts))}
                className={cn(TOUCH, 'font-mono text-[13px]')}
              >
                {label}
              </Button>
            ))}
      </div>

      <div className="mt-4 min-h-5 text-[13px] text-subtle">
        {!open ? (
          <p>This market isn&apos;t trading{market.pause ? ': an admin has paused it.' : '.'}</p>
        ) : check.problem ? (
          <p id={problemId} className="text-down">
            {check.problem}
          </p>
        ) : preview ? (
          <>
            <p className="flex justify-between gap-3" data-testid="limit-cash">
              <span>{preview.cashLabel}</span>
              <b className="font-mono text-[15px] text-ink">{money(preview.cashMicro)}</b>
            </p>
            {preview.feeMicro > 0n && (
              <p className="mt-1 flex justify-between gap-3" data-testid="limit-fee">
                <span>Fee on what fills at once</span>
                <span className="font-mono">{money(preview.feeMicro)}</span>
              </p>
            )}
            <p className={cn('mt-2', preview.fit === 'own' ? 'text-down' : 'text-ink')} data-testid="limit-fit">
              {preview.sentence}
            </p>
            {preview.holds && <p className="mt-1">{preview.holds}</p>}
          </>
        ) : side === 'sell' ? (
          <p>
            You hold {sharesText(held, 2)} {name}.
          </p>
        ) : (
          <p>Pick a price and a number of {name} shares. The order waits on the book at that price until it fills.</p>
        )}
        {/* What placing it did, read out when it arrives. */}
        <div aria-live="polite" aria-atomic="true">
          {note && (
            <p className={cn('mt-2', note.ok ? 'text-up' : 'text-down')} data-testid="limit-note">
              {note.text}
            </p>
          )}
        </div>
      </div>

      {signedIn ? (
        <Button
          type="button"
          size="lg"
          // Not `disabled`: a disabled button drops the focus, and a person placing orders one after another needs it kept.
          aria-disabled={!ready || busy}
          onClick={place}
          className="mt-2 min-h-11 aria-disabled:cursor-default aria-disabled:opacity-50"
        >
          {busy ? 'Placing…' : 'Place limit order'}
        </Button>
      ) : (
        <Button asChild size="lg" className="mt-2 min-h-11">
          <SignInLink>Sign in</SignInLink>
        </Button>
      )}
      <Fine className="mt-3">
        A limit order waits on the book until it fills or you cancel it. Amounts are in {CURRENCY}, play money.
      </Fine>
    </div>
  );
}
