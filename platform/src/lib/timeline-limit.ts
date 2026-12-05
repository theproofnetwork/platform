import type { OutcomeLabel } from '@/components/market-types';
import { cashAt, LEVELS, type BookJson, type LimitOrderRequest } from '@/lib/orders-client';
import { startLevel } from '@/lib/orders-ui';

/**
 * "Estimate the timeline" from the Limit tab (issue #219): the belief dragged on each book market becomes a limit order
 * at the believed price, not a market order. Pure: the trading widget draws and places what this says.
 *
 * - **Which order.** A belief above the market's best ask buys YES at the belief; one below the best bid buys NO at the
 *   other side of it (`100 − level`), as the ticket's Buy tab does: a NO bought against YES held closes pairs (#218),
 *   so it needs no shares and never sells more than held. A belief between the best bid and the best ask is no trade:
 *   the book already says what it says.
 * - **The price** is the belief on the book's tick (`startLevel`, the one the limit form uses: the nearest level).
 *   Above the best ask that level is at least the ask, so the order crosses and fills now at the book's prices, the rest
 *   resting at the belief (good till cancelled, not post-only).
 * - **The size** is the amount staged, as on the Market tab: the most shares whose cost at the limit fits in it, so a
 *   buy never holds more than the amount.
 * - **LMSR markets** have no book and take no limit order: they are left out, and the widget says so.
 */

/** The best bid and ask of a book, as YES levels; `null` where a side is empty. */
export interface Touch {
  bid: number | null;
  ask: number | null;
}

/** The book's best bid and ask: the highest level with anything to sell YES into, the lowest with YES to buy. */
export function touchOf(book: Pick<BookJson, 'asks' | 'bids'>): Touch {
  const size = (l: BookJson['asks'][number]) => BigInt(l.makerMicro) + BigInt(l.othersMicro) + BigInt(l.ownMicro);
  const asks = book.asks.filter((l) => size(l) > 0n).map((l) => l.level);
  const bids = book.bids.filter((l) => size(l) > 0n).map((l) => l.level);
  return { ask: asks.length ? Math.min(...asks) : null, bid: bids.length ? Math.max(...bids) : null };
}

/** One limit order a belief asks for, before it is placed. */
export interface BeliefOrder {
  outcome: OutcomeLabel;
  side: 'buy';
  /** The limit, as a level of `outcome` (a NO order at `n` is the YES price `100 − n`). */
  limitLevel: number;
  /** The YES level of the belief, for the preview. */
  yesLevel: number;
  sharesMicro: bigint;
  /** What it holds if none of it fills: its cost at the limit (`cashAt`), never more than the amount. */
  holdMicro: bigint;
}

/** Why a belief gives no order, in words; or the order. */
export type BeliefPlan = { order: BeliefOrder } | { none: string };

/**
 * The limit order for a belief `q` (YES, 0 to 1) on a market with this touch, spending at most `amountMicro`.
 * Between the bid and the ask, or with nothing to spend, there is none.
 */
export function orderForBelief(q: number, touch: Touch, amountMicro: number): BeliefPlan {
  const yesLevel = startLevel(q);
  const per = LEVELS.perCredit;
  let outcome: OutcomeLabel;
  if (touch.ask !== null && q * per > touch.ask) outcome = 'yes';
  else if (touch.bid !== null && q * per < touch.bid) outcome = 'no';
  else return { none: 'Within the spread: no order.' };
  const limitLevel = outcome === 'yes' ? yesLevel : per - yesLevel;
  const amount = BigInt(Math.max(0, Math.floor(amountMicro)));
  // The most shares whose cost at the limit, rounded up, is within the amount.
  const sharesMicro = (amount * BigInt(per)) / BigInt(limitLevel);
  if (sharesMicro <= 0n) return { none: 'Too small to trade.' };
  return {
    order: { outcome, side: 'buy', limitLevel, yesLevel, sharesMicro, holdMicro: cashAt(limitLevel, sharesMicro) },
  };
}

/** The request the API takes for it: good till cancelled and not post-only, so what crosses fills now. */
export function requestOf(order: BeliefOrder): LimitOrderRequest & { timeInForce: 'GTC'; postOnly: false } {
  return {
    outcome: order.outcome,
    side: order.side,
    sharesMicro: order.sharesMicro.toString(),
    limitLevel: order.limitLevel,
    timeInForce: 'GTC',
    postOnly: false,
  };
}

/** What an order is, for its key: two tries of the same order share one key, a changed order gets a new one. */
function signature(marketId: string, order: BeliefOrder): string {
  return `${marketId}:${order.outcome}:${order.limitLevel}:${order.sharesMicro}`;
}

/**
 * The idempotency key of a market's order: the one it had while the order is the same (a retry after no answer returns
 * the first order, never a second), a fresh one once the order changed or was placed. `keys` is the widget's, by market.
 */
export function keyFor(
  keys: Map<string, { signature: string; key: string }>,
  marketId: string,
  order: BeliefOrder,
  fresh: () => string,
): string {
  const sig = signature(marketId, order);
  const known = keys.get(marketId);
  if (known && known.signature === sig) return known.key;
  const key = fresh();
  keys.set(marketId, { signature: sig, key });
  return key;
}

/** One row of the preview: a book market and its order, or why it has none. */
export interface PlanRow {
  marketId: string;
  plan: BeliefPlan;
}

/**
 * The orders for a problem's beliefs (issue #219): one per book market whose belief was moved, in the markets' order.
 * `left` counts the markets without a book (the LMSR's), which take no limit order: the widget says they are left out.
 */
export function planOrders(
  markets: readonly { id: string; hasBook?: boolean }[],
  beliefs: ReadonlyMap<string, { q: number; amountMicro: number }>,
  touches: ReadonlyMap<string, Touch>,
): { rows: PlanRow[]; left: number; totalHoldMicro: bigint } {
  const rows: PlanRow[] = [];
  let left = 0;
  let totalHoldMicro = 0n;
  for (const m of markets) {
    if (m.hasBook !== true) {
      left += 1;
      continue;
    }
    const belief = beliefs.get(m.id);
    if (!belief) continue;
    const touch = touches.get(m.id);
    const plan: BeliefPlan = touch
      ? orderForBelief(belief.q, touch, belief.amountMicro)
      : { none: 'Reading the book…' };
    if ('order' in plan) totalHoldMicro += plan.order.holdMicro;
    rows.push({ marketId: m.id, plan });
  }
  return { rows, left, totalHoldMicro };
}

/** A belief on one market from the Limit tab: the YES limit price (on the tick) and the amount to spend on it. */
export interface LimitBeliefState {
  q: number;
  amountMicro: number;
}

/**
 * A drag on the Limit tab's plot (#219's sign-off): it sets the limit price, on the book's tick, and nothing else. The
 * size is the market's own if it has one, else `defaultAmountMicro` (the last one typed): never from the drag.
 */
export function dragTo(prev: LimitBeliefState | undefined, q: number, defaultAmountMicro: number): LimitBeliefState {
  return { q: startLevel(q) / LEVELS.perCredit, amountMicro: prev?.amountMicro ?? defaultAmountMicro };
}

/** A size typed on the Limit tab: it changes the order's shares and hold, never its price. */
export function sizeTo(prev: LimitBeliefState, amountMicro: number): LimitBeliefState {
  return { q: prev.q, amountMicro };
}
