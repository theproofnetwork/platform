'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { MarketJson, OutcomeLabel, PositionJson } from '@/components/market-types';
import { useOrder } from '@/components/orders';
import { sharesForStake, useQuote } from '@/components/quote';
import { SignInLink } from '@/components/SignInLink';
import { cn } from '@/components/ui';
import { CURRENCY_PREFIX, CURRENCY_SUFFIX, money, pct, shares as sharesText } from '@/lib/format';
import { parseUnits } from '@/lib/money';
import { MIN_STAKE_MICRO } from '@/lib/stake';
import { FirstTradeDialog, firstTradeDue, markFirstTradeShown } from './FirstTrade';

/** The quick amounts under the amount: each adds to it. */
export const QUICK_ADD = [1, 5, 10, 100] as const;

const SIDES: OutcomeLabel[] = ['yes', 'no'];

function priceOf(m: MarketJson, side: OutcomeLabel): number {
  return m.outcomes.find((o) => o.label === side)?.price ?? 0.5;
}

/** "12.5" from 12_500_000: an amount as it is typed, no symbol. */
function typed(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const cents = (micro % 1_000_000n) / 10_000n;
  return cents === 0n ? whole.toString() : `${whole}.${cents.toString().padStart(2, '0').replace(/0$/, '')}`;
}

/**
 * The trade box (#171), after Polymarket's: one market, Buy or Sell, Yes or No at their prices, an amount
 * with quick adds, and one Trade button. Buying stakes an amount and shows what it wins; selling sells
 * shares held. The market is the one picked on the page (a due date in the chart or in "Solved by"), or
 * the first open one. Placing goes through the same quote and order as everywhere (`useQuote`,
 * `useOrder`): the order is bounded by the quote shown, so it never costs more than it said.
 *
 * Signed out, the button is "Sign in", back to this page. "Estimate timeline" opens the belief plot, for
 * trading several due dates at once.
 */
export function TradeBox({
  market,
  markets,
  onPick,
  signedIn,
  positions,
  onFilled,
  onTimeline,
  problemTitle,
  shareUrl,
}: {
  /** The problem's title and link, for the first-trade screen (#171). */
  problemTitle: string;
  shareUrl: string;
  market: MarketJson;
  /** Every open market of the problem, to switch between. */
  markets: MarketJson[];
  onPick: (id: string) => void;
  signedIn: boolean;
  positions: PositionJson[];
  onFilled: () => void;
  /** Opens the timeline estimator; left out when there is only one market to estimate. */
  onTimeline?: () => void;
}) {
  const [mode, setMode] = useState<'buy' | 'sell'>('buy');
  const [side, setSide] = useState<OutcomeLabel>('yes');
  const [amount, setAmount] = useState('');
  const [first, setFirst] = useState<{ side: OutcomeLabel; title: string; due: string; url: string } | null>(null);
  const { send, busy, note } = useOrder(market.id, () => {
    setAmount('');
    onFilled();
  });

  const open = market.status === 'open' && !market.pause;
  const held = BigInt(positions.find((p) => p.marketId === market.id && p.outcome === side)?.sharesMicro ?? '0');
  const value = parseUnits(amount.replace(/[$,\s]/g, ''));
  const idx = market.outcomes.findIndex((o) => o.label === side);

  // Buying: the amount is money staked; selling: it is shares, never more than held.
  const tooSmall = mode === 'buy' && value !== null && value > 0n && value < BigInt(MIN_STAKE_MICRO);
  const tooMany = mode === 'sell' && value !== null && value > held;
  const order =
    value === null || value <= 0n || tooSmall || tooMany || !open
      ? null
      : mode === 'buy'
        ? sharesForStake(market, idx, value)
        : -value;
  const quote = useQuote(market.id, side, order !== null && order !== 0n ? order : null, market.outcomes);
  const cost = quote ? BigInt(quote.costMicro) : null;

  function add(units: number) {
    const now = value !== null && value > 0n ? value : 0n;
    setAmount(typed(now + BigInt(units) * 1_000_000n));
  }

  async function trade() {
    if (!quote || order === null) return;
    // A first buy, as far as this browser knows: no shares held here, and the screen never shown.
    const firstBuy = mode === 'buy' && positions.length === 0 && firstTradeDue();
    const r = await send(side, order.toString(), quote.costMicro);
    if (r.ok && firstBuy) {
      markFirstTradeShown();
      setFirst({ side, title: problemTitle, due: market.label.replace(/^by /, ''), url: shareUrl });
    }
  }

  const several = markets.length > 1;

  return (
    <section aria-label="Trade" className="border border-rule bg-card font-sans">
      <div className="px-5 pt-4">
        <div className="text-[13px] text-muted">Solved by</div>
        {several ? (
          <label className="mt-0.5 block">
            <span className="sr-only">Due date</span>
            <select
              value={market.id}
              onChange={(e) => onPick(e.target.value)}
              className="-ml-0.5 w-full cursor-pointer bg-transparent font-serif text-[19px] text-ink focus:outline-none"
            >
              {markets.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label.replace(/^by /, '')}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <div className="mt-0.5 font-serif text-[19px]">{market.label.replace(/^by /, '')}</div>
        )}
      </div>

      <div role="tablist" aria-label="Buy or sell" className="mt-3 flex gap-5 border-b border-rule-soft px-5">
        {(['buy', 'sell'] as const).map((m) => (
          <button
            key={m}
            role="tab"
            type="button"
            aria-selected={mode === m}
            onClick={() => {
              setMode(m);
              setAmount('');
            }}
            className={cn(
              '-mb-px cursor-pointer border-b-2 pb-2 text-[15px]',
              mode === m ? 'border-ink font-medium text-ink' : 'border-transparent text-muted hover:text-ink',
            )}
          >
            {m === 'buy' ? 'Buy' : 'Sell'}
          </button>
        ))}
      </div>

      <div className="px-5 pt-4 pb-5">
        <div role="radiogroup" aria-label="Yes or No" className="grid grid-cols-2 gap-2">
          {SIDES.map((s) => {
            const on = side === s;
            return (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => setSide(s)}
                className={cn(
                  'cursor-pointer border py-2.5 text-[15px] transition-colors',
                  on
                    ? s === 'yes'
                      ? 'border-up bg-up text-white'
                      : 'border-down bg-down text-white'
                    : 'border-rule bg-highlight text-subtle hover:border-rule-strong',
                )}
              >
                {s === 'yes' ? 'Yes' : 'No'} <span className="font-mono font-medium">{pct(priceOf(market, s))}</span>
              </button>
            );
          })}
        </div>

        <label className="mt-5 flex items-center justify-between gap-3">
          <span className="text-[15px]">{mode === 'buy' ? 'Amount' : 'Shares'}</span>
          <span className="flex min-w-0 items-baseline font-mono text-[34px] leading-none">
            {mode === 'buy' && <span className={cn(value ? 'text-ink' : 'text-faint')}>{CURRENCY_PREFIX}</span>}
            <input
              inputMode="decimal"
              placeholder="0"
              value={amount}
              disabled={!open || busy}
              aria-label={mode === 'buy' ? 'Amount to stake' : 'Shares to sell'}
              onChange={(e) => setAmount(e.target.value)}
              style={{ width: `${Math.max(1, amount.length || 1)}ch` }}
              className="min-w-0 bg-transparent text-right placeholder:text-faint focus:outline-none"
            />
            {mode === 'buy' && <span className="text-[22px] text-faint">{CURRENCY_SUFFIX}</span>}
          </span>
        </label>

        <div className="mt-3 flex justify-end gap-1.5">
          {mode === 'buy'
            ? QUICK_ADD.map((n) => (
                <button
                  key={n}
                  type="button"
                  disabled={!open || busy}
                  onClick={() => add(n)}
                  className="cursor-pointer border border-rule bg-highlight px-2.5 py-1 font-mono text-[13px] text-subtle hover:border-ink hover:text-ink disabled:opacity-50"
                >
                  +{CURRENCY_PREFIX}
                  {n}
                </button>
              ))
            : (
                [
                  ['25%', 4n],
                  ['50%', 2n],
                  ['Max', 1n],
                ] as const
              ).map(([label, d]) => (
                <button
                  key={label}
                  type="button"
                  disabled={!open || busy || held === 0n}
                  onClick={() => setAmount(sharesText(held / d, 2))}
                  className="cursor-pointer border border-rule bg-highlight px-2.5 py-1 font-mono text-[13px] text-subtle hover:border-ink hover:text-ink disabled:opacity-50"
                >
                  {label}
                </button>
              ))}
        </div>

        <div className="mt-4 min-h-5 text-[13px] text-subtle">
          {!open ? (
            <p>This market isn&apos;t trading{market.pause ? ': an admin has paused it.' : '.'}</p>
          ) : tooSmall ? (
            <p className="text-down">The smallest stake is {money(BigInt(MIN_STAKE_MICRO))}.</p>
          ) : tooMany ? (
            <p className="text-down">
              You hold {sharesText(held, 2)} {side.toUpperCase()}.
            </p>
          ) : quote && cost !== null && order !== null ? (
            mode === 'buy' ? (
              <p className="flex justify-between">
                <span>
                  To win if {side === 'yes' ? 'proved' : 'not proved'} · avg {pct(Number(cost) / Number(order))}
                </span>
                <b className="font-mono text-[15px] text-up">{money(order)}</b>
              </p>
            ) : (
              <p className="flex justify-between">
                <span>You receive</span>
                <b className="font-mono text-[15px] text-ink">{money(-cost)}</b>
              </p>
            )
          ) : mode === 'sell' ? (
            <p>
              You hold {sharesText(held, 2)} {side.toUpperCase()}.
            </p>
          ) : null}
          {note && <p className={cn('mt-1', note.ok ? 'text-up' : 'text-down')}>{note.text}</p>}
        </div>

        {signedIn ? (
          <button
            type="button"
            disabled={!quote || order === null || busy}
            onClick={trade}
            className="mt-2 w-full cursor-pointer bg-ink py-3 text-[15px] font-semibold text-white disabled:cursor-default disabled:opacity-40"
          >
            {busy ? 'Trading…' : 'Trade'}
          </button>
        ) : (
          <SignInLink className="mt-2 block w-full bg-ink py-3 text-center text-[15px] font-semibold text-white hover:no-underline">
            Sign in
          </SignInLink>
        )}

        {onTimeline && (
          <button
            type="button"
            onClick={onTimeline}
            className="mt-3 w-full cursor-pointer text-center text-[13px] text-muted underline decoration-dotted underline-offset-2 hover:text-ink"
          >
            Estimate the timeline across due dates
          </button>
        )}
      </div>
      <FirstTradeDialog trade={first} onClose={() => setFirst(null)} />
      <p className="border-t border-rule-soft px-5 py-2.5 text-center text-[12px] text-faint">
        Play money. By trading, you agree to the{' '}
        <Link href="/terms" className="underline underline-offset-2 hover:text-ink">
          Terms
        </Link>
        .
      </p>
    </section>
  );
}
