'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import type { MarketJson, OutcomeLabel, PositionJson } from '@/components/market-types';
import { useOrder } from '@/components/orders';
import { sharesForStake, useQuote } from '@/components/quote';
import { SignInLink } from '@/components/SignInLink';
import { OUTCOME } from '@/components/outcome';
import { Button, cn, SegmentedControl, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui';
import { CURRENCY, money, pct, shares as sharesText } from '@/lib/format';
import { largeTrade, tradeStep } from '@/lib/large-trade';
import { parseUnits } from '@/lib/money';
import { MIN_STAKE_MICRO } from '@/lib/stake';
import { FirstTradeDialog, firstTradeDue, markFirstTradeShown } from './FirstTrade';
import { LargeTradeWarning } from './LargeTradeWarning';

/** The quick amounts under the amount: each adds to it. */
export const QUICK_ADD = [10, 100, 500, 1000] as const;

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
 * `useOrder`): the order is bounded by the quote shown, so it never costs more than it said. A large trade
 * (`lib/large-trade.ts`, #93) warns on the first press of Trade and places on the second.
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
  balanceMicro = null,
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
  /** The viewer's balance, for the warning on a trade that spends a large share of it (#93); `null` signed out. */
  balanceMicro?: string | null;
  onFilled: () => void;
  /** Opens the timeline estimator; left out when there is only one market to estimate. */
  onTimeline?: () => void;
}) {
  const [mode, setMode] = useState<'buy' | 'sell'>('buy');
  const [side, setSide] = useState<OutcomeLabel>('yes');
  const [amount, setAmount] = useState('');
  const [first, setFirst] = useState<{ side: OutcomeLabel; title: string; due: string; url: string } | null>(null);
  // The order the large-trade warning is showing for (#93): the next press of Trade places it.
  const [warnedFor, setWarnedFor] = useState<string | null>(null);
  const warningId = useId();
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
  // Large when the quote moves the price by 30 points or more, or spends over half the balance (#93).
  const large =
    quote && cost !== null
      ? largeTrade(
          [{ marketId: market.id, outcome: side, from: quote.priceBefore, to: quote.priceAfter }],
          cost,
          balanceMicro,
        )
      : null;
  // Any change to what is asked for takes the warning away, so it is never confirmed for another trade. Keyed by
  // the amount typed, not the shares it buys, which a poll re-sizes: the order stays bounded by the quote shown.
  const orderKey = `${market.id}:${mode}:${side}:${value}`;
  const warned = large !== null && order !== null && warnedFor === orderKey;

  function add(units: number) {
    const now = value !== null && value > 0n ? value : 0n;
    setAmount(typed(now + BigInt(units) * 1_000_000n));
  }

  async function trade() {
    if (!quote || order === null) return;
    if (tradeStep(large, warned) === 'warn') {
      setWarnedFor(orderKey);
      return;
    }
    // A first buy, as far as this browser knows: no shares held here, and the screen never shown.
    const firstBuy = mode === 'buy' && positions.length === 0 && firstTradeDue();
    const r = await send(side, order.toString(), quote.costMicro);
    // Placed: the same order typed again is a new trade, and warns again. A failed one stays confirmed.
    if (r.ok) setWarnedFor(null);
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

      <Tabs
        value={mode}
        onValueChange={(m) => {
          setMode(m as 'buy' | 'sell');
          setAmount('');
        }}
      >
        <TabsList aria-label="Buy or sell" className="mt-3 gap-5 border-b border-rule-soft px-5">
          {(['buy', 'sell'] as const).map((m) => (
            <TabsTrigger
              key={m}
              value={m}
              className="border-0 border-b-2 px-0 pt-0 pb-2 data-[state=active]:border-ink data-[state=active]:bg-transparent data-[state=active]:font-medium"
            >
              {m === 'buy' ? 'Buy' : 'Sell'}
            </TabsTrigger>
          ))}
        </TabsList>

        {/* One panel for both: what it asks for changes with the tab. */}
        <TabsContent value={mode} className="px-5 pt-4 pb-5">
          <SegmentedControl
            aria-label="Yes or No"
            size="lg"
            className="gap-2"
            value={side}
            onValueChange={setSide}
            options={SIDES.map((s) => ({
              value: s,
              label: (
                <>
                  {s === 'yes' ? 'Yes' : 'No'} <span className="font-mono font-medium">{pct(priceOf(market, s))}</span>
                </>
              ),
              selectedClassName: `${OUTCOME[s].selected} data-[state=off]:bg-highlight data-[state=off]:text-subtle data-[state=off]:hover:border-rule-strong`,
            }))}
          />

          <label className="mt-5 flex items-center justify-between gap-3">
            <span className="text-[15px]">{mode === 'buy' ? 'Amount' : 'Shares'}</span>
            <span className="flex min-w-0 items-baseline font-mono text-[34px] leading-none">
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
              {mode === 'buy' && <span className="ml-2 text-[22px] text-faint">{CURRENCY}</span>}
            </span>
          </label>

          <div className="mt-3 flex justify-end gap-1.5">
            {mode === 'buy'
              ? QUICK_ADD.map((n) => (
                  <Button
                    key={n}
                    type="button"
                    variant="subtle"
                    size="sm"
                    disabled={!open || busy}
                    onClick={() => add(n)}
                    className="font-mono text-[13px]"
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
                ).map(([label, d]) => (
                  <Button
                    key={label}
                    type="button"
                    variant="subtle"
                    size="sm"
                    disabled={!open || busy || held === 0n}
                    onClick={() => setAmount(sharesText(held / d, 2))}
                    className="font-mono text-[13px]"
                  >
                    {label}
                  </Button>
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
            <Button
              type="button"
              size="lg"
              disabled={!quote || order === null || busy}
              aria-describedby={warned ? warningId : undefined}
              onClick={trade}
              className="mt-2"
            >
              {busy ? 'Trading…' : warned ? 'Trade anyway' : 'Trade'}
            </Button>
          ) : (
            <Button asChild size="lg" className="mt-2">
              <SignInLink>Sign in</SignInLink>
            </Button>
          )}

          {warned && <LargeTradeWarning id={warningId} trade={large} confirm="Trade anyway" />}

          {onTimeline && (
            <Button
              type="button"
              variant="quiet"
              onClick={onTimeline}
              className="mt-3 block w-full font-sans text-[13px]"
            >
              Estimate the timeline across due dates
            </Button>
          )}
        </TabsContent>
      </Tabs>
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
