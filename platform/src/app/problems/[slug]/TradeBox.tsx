'use client';

import Link from 'next/link';
import { forecastGroups, forecastLabel, forecastPair } from '@/lib/forecast';
import { useEffect, useState } from 'react';
import { listen, say } from '@/lib/ticket-link';
import type { MarketJson, OutcomeLabel, PositionJson, QuoteJson } from '@/components/market-types';
import { HelpMark } from '@/components/HelpMark';
import { useOrder } from '@/components/orders';
import { marketHasBook } from '@/lib/book-view';
import { sharesForStake, useQuote, useRestingDepth } from '@/components/quote';
import { SignInLink } from '@/components/SignInLink';
import { OUTCOME } from '@/components/outcome';
import { Button, cn, SegmentedControl, Tabs, TabsContent, TabsList, TabsTrigger, Tip } from '@/components/ui';
import { bonusStatusLine, type DailyBonusStatusJson } from '@/lib/daily-bonus';
import { CURRENCY, money, pct, shares as sharesText } from '@/lib/format';
import { makerUi, type MakerUi } from '@/lib/maker-ui';
import { parseAmount } from '@/lib/money';
import { redeemedBy } from '@/lib/redeem';
import { bookGuard, hasBook } from '@/lib/orders-ui';
import { MIN_STAKE_MICRO } from '@/lib/stake';
import { FirstTradeDialog, firstTradeDue, markFirstTradeShown } from './FirstTrade';
import { LimitOrderForm, OrderKindSwitch, type OrderKind } from './LimitOrderForm';
import { heldIn, RedeemNote } from './RedeemNote';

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
 * What the amount field holds (#214): its micro-units, or what is wrong with the text, in words. Nothing typed
 * is neither.
 */
export function readAmount(text: string): { value: bigint | null; problem: string | null } {
  const t = text.replace(/[$,\s]/g, '');
  if (t === '') return { value: null, problem: null };
  const parsed = parseAmount(t);
  return 'micro' in parsed ? { value: parsed.micro, problem: null } : { value: null, problem: parsed.problem };
}

/**
 * A minus sign in front of the amount means the other tab (#214, as asked in the review of #231): the sign is
 * taken out, what follows stays, and Buy becomes Sell or Sell becomes Buy. A second sign is left in the text,
 * where `readAmount` says that an amount can't be negative.
 */
export function flipOnMinus(text: string, mode: 'buy' | 'sell'): { text: string; mode: 'buy' | 'sell' } {
  const t = text.replace(/[$,\s]/g, '');
  if (!/^[-−–]/.test(t)) return { text, mode };
  return { text: t.slice(1), mode: mode === 'buy' ? 'sell' : 'buy' };
}

/** Whether an order of `sharesMicro` is at least half of `room`, the most the book takes: only then is the limit worth a line. */
function atLeastHalf(sharesMicro: string, room: bigint): boolean {
  const size = BigInt(sharesMicro);
  return (size < 0n ? -size : size) * 2n >= (room < 0n ? -room : room);
}

/**
 * What the quote says besides the amount, before the order (#408): the fee (a buy pays it on top, a sell has it taken
 * off: the amount above says which) and with it what a buy pays in all, with a "?" where the maker says what the fee
 * does; where the trade takes the price, for a maker whose price a trade moves; and, for a maker that ends (the book),
 * the most it takes of an order like this one.
 */
export function QuoteExtras({
  quote,
  mode,
  side,
  ui,
  closesAll,
}: {
  quote: QuoteJson;
  mode: 'buy' | 'sell';
  side: OutcomeLabel;
  ui: MakerUi;
  /** Every share bought is closed against the other side at once: the cost line already says what is paid. */
  closesAll: boolean;
}) {
  const fee = BigInt(quote.feeMicro ?? '0');
  const room = quote.maxSharesMicro == null ? null : BigInt(quote.maxSharesMicro);
  return (
    <>
      {fee > 0n && (
        <>
          <p className="mt-1 flex justify-between" data-testid="trade-fee">
            <span>
              Fee
              {ui.feeTip && <HelpMark tip={ui.feeTip} label="About the fee" />}
            </span>
            <span className="font-mono">{money(fee)}</span>
          </p>
          {mode === 'buy' && !closesAll && (
            <p className="flex justify-between" data-testid="trade-total">
              <span>You pay in all</span>
              <b className="font-mono text-[15px] text-ink">{money(BigInt(quote.costMicro) + fee)}</b>
            </p>
          )}
        </>
      )}
      {room !== null && atLeastHalf(quote.sharesMicro, room) && (
        <p className="mt-1 flex justify-between" data-testid="trade-limit">
          <span>
            Max size
            <HelpMark tip="The most you can buy before the price reaches 99%." label="About the max size" />
          </span>
          <span className="font-mono">{sharesText(room < 0n ? -room : room, 2)} shares</span>
        </p>
      )}
      {ui.priceImpact && (
        <p className="mt-1 flex justify-between" data-testid="price-impact">
          <span>{side === 'yes' ? 'Yes' : 'No'} price</span>
          <span className="font-mono">
            {pct(quote.priceBefore, true)} → {pct(quote.priceAfter, true)}
          </span>
        </p>
      )}
    </>
  );
}

/**
 * The lines the market's maker adds besides the fee and the price (`MakerUi.tradeLines`): for the LMSR the market's
 * collateral, with what it is on hover. A maker without such a line shows none. Of the market, not of the quote, so
 * they are there before an amount is typed.
 */
export function TradeLines({ market, ui }: { market: Pick<MarketJson, 'collateralMicro' | 'b'>; ui: MakerUi }) {
  return ui.tradeLines(market).map((line) => (
    <p key={line.label} className="mt-1 flex justify-between" data-testid="trade-line">
      <Tip content={line.tip}>
        <span tabIndex={0} className="underline decoration-dotted underline-offset-2 max-sm:-my-2.5 max-sm:py-2.5">
          {line.label}
        </span>
      </Tip>
      <span className="font-mono">{money(line.valueMicro, 0)}</span>
    </p>
  ));
}

/** The market's lines (the collateral) under the button, the same block and place on the Market and the Limit tab. */
export function TradeLinesBlock({ market, ui }: { market: Pick<MarketJson, 'collateralMicro' | 'b'>; ui: MakerUi }) {
  return (
    <div className="mt-3 text-[13px] text-subtle empty:hidden">
      <TradeLines market={market} ui={ui} />
    </div>
  );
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
  shareImage,
  dailyBonus = null,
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
  /**
   * Opens the timeline estimator; left out when there is only one market to estimate. From the Limit tab it opens it
   * for limit orders (#219).
   */
  onTimeline?: (kind?: 'market' | 'limit') => void;
  /** Its picture, for "Include image" there (#383): a path on this site, and its file's name without `.png`. */
  shareImage?: { path: string; fileName: string };
  /**
   * Where the daily trading bonus stands for the signed-in trader (#223, `GET /me`'s `dailyBonus`): one quiet line
   * under the ticket. `null` hides it: signed out, the bonus off, or an account that can't get it.
   */
  dailyBonus?: DailyBonusStatusJson | null;
}) {
  const mixed = forecastGroups(markets).length > 1;
  const [mode, setMode] = useState<'buy' | 'sell'>('buy');
  const [side, setSide] = useState<OutcomeLabel>('yes');
  const [amount, setAmount] = useState('');
  // A market with a book takes limit orders too (#219): Market or Limit, the limit form in `LimitOrderForm`.
  const [kind, setKind] = useState<OrderKind>('market');
  // A click on a price in the book: the ticket takes that price (and side), as a new limit form.
  const [fill, setFill] = useState<{ level: number; nonce: number } | null>(null);
  const limit = hasBook(market) && kind === 'limit';
  // The book beside the ticket follows its outcome, and a click on a price there fills the ticket.
  useEffect(() => {
    say({ kind: 'outcome', marketId: market.id, outcome: side });
  }, [market.id, side]);
  useEffect(
    () =>
      listen(market.id, (m) => {
        if (m.kind !== 'pick') return;
        setSide(m.outcome);
        setMode(m.side);
        setKind('limit');
        setFill((f) => ({ level: m.level, nonce: (f?.nonce ?? 0) + 1 }));
      }),
    [market.id],
  );
  const [first, setFirst] = useState<{
    side: OutcomeLabel;
    title: string;
    due: string;
    url: string;
    image?: { path: string; fileName: string };
  } | null>(null);
  const { send, busy, note } = useOrder(market.id, () => {
    setAmount('');
    onFilled();
  });

  const open = market.status === 'open' && !market.pause;
  const held = BigInt(positions.find((p) => p.marketId === market.id && p.outcome === side)?.sharesMicro ?? '0');
  const { value, problem: typedProblem } = readAmount(amount);
  const idx = market.outcomes.findIndex((o) => o.label === side);
  // What a buy meets before the maker's levels, so the shares a stake pays for are worked out against the same book.
  const resting = useRestingDepth(market.id, marketHasBook(market), market.outcomes);

  // Buying: the amount is money staked; selling: it is shares, never more than held.
  const tooSmall = mode === 'buy' && value !== null && value > 0n && value < BigInt(MIN_STAKE_MICRO);
  const tooMany = mode === 'sell' && value !== null && value > held;
  const order =
    value === null || value <= 0n || tooSmall || tooMany || !open
      ? null
      : mode === 'buy'
        ? sharesForStake(market, idx, value, resting)
        : -value;
  const quote = useQuote(market.id, side, order !== null && order !== 0n ? order : null, market.outcomes);
  const cost = quote ? BigInt(quote.costMicro) : null;
  // The fee comes with the quote, said before the order (#408): on top of a buy's cost, out of a sell's proceeds.
  const fee = quote ? BigInt(quote.feeMicro ?? '0') : 0n;
  const ui = makerUi(market.maker);
  // The pairs this order closes, said before it (#218): the engine's rule on what the page shows the account holds.
  const redeemPairs = quote && order !== null && signedIn ? redeemedBy(heldIn(positions, market.id), side, order) : 0n;

  function add(units: number) {
    const now = value !== null && value > 0n ? value : 0n;
    setAmount(typed(now + BigInt(units) * 1_000_000n));
  }

  async function trade() {
    if (!quote || order === null) return;
    // A first buy, as far as this browser knows: no shares held here, and the screen never shown.
    const firstBuy = mode === 'buy' && positions.length === 0 && firstTradeDue();
    // On a book market the order carries a worst-price guard: the quoted cost plus 1%, so a book that moved meanwhile
    // refuses it (slippage_exceeded) instead of filling far worse than shown. Other markets send the quote as it is.
    const guard = hasBook(market) ? bookGuard(BigInt(quote.costMicro)).toString() : quote.costMicro;
    const r = await send(side, order.toString(), guard);
    if (r.ok && firstBuy) {
      markFirstTradeShown();
      setFirst({ side, title: problemTitle, due: market.label.replace(/^by /, ''), url: shareUrl, image: shareImage });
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
              className="-ml-0.5 w-full cursor-pointer bg-transparent font-serif text-[19px] text-ink focus:outline-none max-sm:py-3"
            >
              {markets.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label.replace(/^by /, '')}
                  {mixed &&
                    ` · ${
                      markets.some(
                        (other) => other.verifier.name === m.verifier.name && forecastPair(other) !== forecastPair(m),
                      )
                        ? forecastLabel(m, markets)
                        : m.verifier.name
                    }`}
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
              className="border-0 border-b-2 px-0 pt-0 pb-2 max-sm:-mx-3 max-sm:px-3 data-[state=active]:border-ink data-[state=active]:bg-transparent data-[state=active]:font-medium"
            >
              {m === 'buy' ? 'Buy' : 'Sell'}
            </TabsTrigger>
          ))}
        </TabsList>
        {hasBook(market) && <OrderKindSwitch kind={kind} onChange={setKind} />}

        {/* One panel for both: what it asks for changes with the tab. */}
        <TabsContent value={limit ? 'limit' : mode} className="px-5 pt-4 pb-5">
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
              selectedClassName: `max-sm:min-h-11 ${OUTCOME[s].selected} data-[state=off]:bg-highlight data-[state=off]:text-subtle data-[state=off]:hover:border-rule-strong`,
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
                onChange={(e) => {
                  const next = flipOnMinus(e.target.value, mode);
                  if (next.mode !== mode) setMode(next.mode);
                  setAmount(next.text);
                }}
                style={{ width: `${Math.max(1, amount.length || 1)}ch` }}
                className="min-w-0 max-sm:min-h-11 bg-transparent text-right placeholder:text-faint focus:outline-none"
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
                    className="font-mono text-[13px] max-sm:min-h-11"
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
                    className="font-mono text-[13px] max-sm:min-h-11"
                  >
                    {label}
                  </Button>
                ))}
          </div>

          <div className="mt-4 min-h-5 text-[13px] text-subtle">
            {!open ? (
              <p>This market isn&apos;t trading{market.pause ? ': an admin has paused it.' : '.'}</p>
            ) : typedProblem ? (
              <p className="text-down">{typedProblem}</p>
            ) : tooSmall ? (
              <p className="text-down">The smallest stake is {money(BigInt(MIN_STAKE_MICRO))}.</p>
            ) : tooMany ? (
              <p className="text-down">
                You hold {sharesText(held, 2)} {side.toUpperCase()}.
              </p>
            ) : quote && cost !== null && order !== null ? (
              mode === 'buy' ? (
                <p className="flex justify-between">
                  {order > redeemPairs ? (
                    <>
                      <span>
                        To win if {side === 'yes' ? 'proved' : 'not proved'} · avg {pct(Number(cost) / Number(order))}
                      </span>
                      <b className="font-mono text-[15px] text-up">{money(order - redeemPairs)}</b>
                    </>
                  ) : (
                    // Every share bought is closed against the other side at once: nothing is left to win.
                    <>
                      <span>You pay · avg {pct(Number(cost) / Number(order))}</span>
                      <b className="font-mono text-[15px] text-ink">{money(cost + fee)}</b>
                    </>
                  )}
                </p>
              ) : (
                <p className="flex justify-between">
                  <span>You receive</span>
                  <b className="font-mono text-[15px] text-ink">{money(-cost - fee)}</b>
                </p>
              )
            ) : mode === 'sell' ? (
              <p>
                You hold {sharesText(held, 2)} {side.toUpperCase()}.
              </p>
            ) : null}
            {quote && order !== null && (
              <QuoteExtras quote={quote} mode={mode} side={side} ui={ui} closesAll={order <= redeemPairs} />
            )}
            {redeemPairs > 0n && <RedeemNote pairsMicro={redeemPairs} side={side} mode={mode} />}
            {note && <p className={cn('mt-1', note.ok ? 'text-up' : 'text-down')}>{note.text}</p>}
            {note?.bonus && (
              <p className="mt-1 font-medium text-up" data-testid="daily-bonus-paid">
                {note.bonus}
              </p>
            )}
          </div>

          {signedIn ? (
            <Button
              type="button"
              size="lg"
              disabled={!quote || order === null || busy}
              onClick={trade}
              className="mt-2"
            >
              {busy ? 'Trading…' : 'Trade'}
            </Button>
          ) : (
            <Button asChild size="lg" className="mt-2">
              <SignInLink>Sign in</SignInLink>
            </Button>
          )}

          <TradeLinesBlock market={market} ui={ui} />

          {onTimeline && (
            <Button
              type="button"
              variant="quiet"
              onClick={() => onTimeline('market')}
              className="mt-3 block w-full font-sans text-[13px] max-sm:py-3"
            >
              Estimate the timeline across due dates
            </Button>
          )}
        </TabsContent>
        {limit && (
          <TabsContent value={mode}>
            <LimitOrderForm
              key={`${market.id}:${mode}:${fill?.nonce ?? 0}`}
              initialLevel={fill?.level}
              lines={<TradeLinesBlock market={market} ui={ui} />}
              market={market}
              side={mode}
              outcome={side}
              onOutcome={setSide}
              signedIn={signedIn}
              positions={positions}
              quickAdd={QUICK_ADD}
              onPlaced={onFilled}
            />
            {/* The same estimator from the Limit tab: the beliefs become limit orders at their prices (#219). */}
            {onTimeline && (
              <div className="px-5 pb-5">
                <Button
                  type="button"
                  variant="quiet"
                  onClick={() => onTimeline('limit')}
                  className="block w-full font-sans text-[13px]"
                >
                  Estimate the timeline across due dates
                </Button>
              </div>
            )}
          </TabsContent>
        )}
      </Tabs>
      {signedIn && bonusStatusLine(dailyBonus) && (
        <p className="px-5 pb-3 text-center text-[12px] text-muted" data-testid="daily-bonus">
          {bonusStatusLine(dailyBonus)}
        </p>
      )}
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
