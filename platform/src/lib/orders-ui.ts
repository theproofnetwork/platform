import type { OutcomeLabel } from '@/components/market-types';
import { money, pairs, shares as sharesText } from '@/lib/format';
import { parseAmount } from '@/lib/money';
import {
  cashAt,
  LEVELS,
  MAX_OPEN_ORDERS,
  MIN_ORDER_MICRO,
  routeMissing,
  type BookJson,
  type LimitOrderJson,
  type LimitOrderResultJson,
  type OrderSide,
  type TradeQuoteJson,
} from '@/lib/orders-client';

/**
 * What a page shows for limit orders on a market with a book (issue #219): the pure parts, with no React and no
 * fetch, so that tests can say what a person reads. Money maths is the engine's (`cashAt`, through
 * `lib/orders-client.ts`) and the server's (a quote); this file chooses words, walks the book's sizes and checks what
 * was typed, and rounds no money itself.
 *
 * The prices a limit order can take are the book's levels (`LEVELS`): whole percents from 1% to 99% today. A level is a
 * price an order can rest at, next to the maker's own offers.
 */

/** Whether a market has a book, and so takes limit orders: only then the trade box offers one. */
export function hasBook(market: { hasBook?: boolean }): boolean {
  return market.hasBook === true;
}

const nameOf = (outcome: OutcomeLabel) => outcome.toUpperCase();

// ---------------------------------------------------------------------------
// The price: a level of the book
// ---------------------------------------------------------------------------

/** A level as a price, the way the trade box shows prices: "42%" (and "42.5%" when the book's steps are finer). */
export function levelText(level: number): string {
  const decimals = Math.max(0, String(LEVELS.perCredit).length - 3);
  return `${((level * 100) / LEVELS.perCredit).toFixed(decimals)}%`;
}

/** The nearest level to `level`, kept inside the book. */
export function clampLevel(level: number): number {
  if (!Number.isFinite(level)) return LEVELS.min;
  return Math.min(LEVELS.max, Math.max(LEVELS.min, Math.round(level)));
}

/** One step up or down the levels, stopping at the ends of the book. */
export function stepLevel(level: number, by: 1 | -1): number {
  return clampLevel(level + by);
}

/** The level a price (0 to 1, as the trade box has it) starts the stepper on: the nearest one. */
export function startLevel(price: number): number {
  return clampLevel(price * LEVELS.perCredit);
}

/** The YES level of an order's level: a NO order at `n` is the other side of a YES order at `perCredit − n`. */
export function yesLevelOf(outcome: OutcomeLabel, level: number): number {
  return outcome === 'yes' ? level : LEVELS.perCredit - level;
}

// ---------------------------------------------------------------------------
// The size
// ---------------------------------------------------------------------------

/** What the shares field holds: its micro-shares, or what is wrong with the text, in words. Nothing typed is neither. */
export function readShares(text: string): { value: bigint | null; problem: string | null } {
  const t = text.replace(/[,\s]/g, '');
  if (t === '') return { value: null, problem: null };
  const parsed = parseAmount(t);
  return 'micro' in parsed ? { value: parsed.micro, problem: null } : { value: null, problem: parsed.problem };
}

/** A number of shares in words: "1 share", "2.5 shares". */
export function sharesWord(micro: string | bigint): string {
  const text = sharesText(micro, 2);
  return `${text} ${text === '1' ? 'share' : 'shares'}`;
}

/** The least a limit order holds, as words. */
export const SMALLEST = `The smallest limit order is ${sharesWord(MIN_ORDER_MICRO)}.`;

export interface OrderCheck {
  /** The size to send: whole and allowed, `null` until the text is something the engine would take. */
  sharesMicro: bigint | null;
  /** What is wrong with it, in words; `null` when nothing is typed or all is well. */
  problem: string | null;
}

/**
 * Whether the size typed can be sent. A sale is of shares held, so no more than `heldMicro`: the engine checks again
 * against the shares an open sale already holds, which the page does not know.
 */
export function checkSize(text: string, side: OrderSide, outcome: OutcomeLabel, heldMicro: bigint): OrderCheck {
  const { value, problem } = readShares(text);
  if (problem) return { sharesMicro: null, problem };
  if (value === null || value === 0n) return { sharesMicro: null, problem: null };
  if (value < MIN_ORDER_MICRO) return { sharesMicro: null, problem: SMALLEST };
  if (side === 'sell' && value > heldMicro) {
    return { sharesMicro: null, problem: `You hold ${sharesText(heldMicro, 2)} ${nameOf(outcome)}.` };
  }
  return { sharesMicro: value, problem: null };
}

/** The text a size is typed as: "12.5", no trailing zeros. */
export function typedShares(micro: bigint): string {
  return sharesText(micro, 6);
}

/** The text after `add` more shares: what the quick adds do to the field. */
export function addShares(text: string, add: number): string {
  const { value } = readShares(text);
  return typedShares((value !== null && value > 0n ? value : 0n) + BigInt(add) * 1_000_000n);
}

/** A part of the shares held, as the field's text: a quarter, a half, all (cut off at two decimals, never rounded up). */
export function portionOf(heldMicro: bigint, parts: 1n | 2n | 4n): string {
  return sharesText(heldMicro / parts, 2);
}

// ---------------------------------------------------------------------------
// The book: what would cross at once
// ---------------------------------------------------------------------------

export interface Crossing {
  /** Shares that would fill at once against the book's sizes, at most the order's size. */
  nowMicro: bigint;
  /** The YES level of an open order of the viewer's own that the order would reach, which the engine refuses. */
  ownYesLevel: number | null;
}

/**
 * How much of an order crosses the book at once, from the book's depth (`GET /markets/{id}/book`, in YES terms): the
 * order meets the other lean, a buy of YES or a sale of NO the asks, a sale of YES or a buy of NO the bids, best level
 * first, as far as its limit allows. Only sizes are added: the cash is the server's (a quote of that many shares).
 * It stops at a level where the viewer has an order of their own, which the engine does not trade with
 * (`self_cross`); the walk is of levels, so this says "may", not "will", for an older order of someone else's first.
 */
export function crossing(
  book: Pick<BookJson, 'asks' | 'bids'>,
  order: { outcome: OutcomeLabel; side: OrderSide; level: number; sizeMicro: bigint },
): Crossing {
  const yesLevel = yesLevelOf(order.outcome, order.level);
  // An order that buys YES or sells NO is a bid and meets asks, cheapest first; the others meet bids, dearest first.
  const bid = (order.outcome === 'yes') === (order.side === 'buy');
  const levels = bid
    ? [...book.asks].sort((a, b) => a.level - b.level)
    : [...book.bids].sort((a, b) => b.level - a.level);
  let left = order.sizeMicro;
  let now = 0n;
  for (const level of levels) {
    if (left === 0n) break;
    if (bid ? level.level > yesLevel : level.level < yesLevel) break;
    if (BigInt(level.ownMicro) > 0n) return { nowMicro: now, ownYesLevel: level.level };
    const take = BigInt(level.makerMicro) + BigInt(level.othersMicro);
    const part = take < left ? take : left;
    now += part;
    left -= part;
  }
  return { nowMicro: now, ownYesLevel: null };
}

// ---------------------------------------------------------------------------
// The preview: what it costs, what it does
// ---------------------------------------------------------------------------

/** How the order meets the book now: all of it, part of it, none of it, not known, or it would reach the viewer's own order. */
export type Fit = 'now' | 'partly' | 'rests' | 'unknown' | 'own';

export interface OrderPreview {
  fit: Fit;
  /** What the money line says: "Most you pay" for a buy, "Least you receive" for a sale. */
  cashLabel: string;
  /** The money line's amount: the whole order at its limit, the worst a buyer pays or the least a seller is paid. */
  cashMicro: bigint;
  /** The taker's fee on what fills at once; 0 when there is none, or the quote is not here yet. */
  feeMicro: bigint;
  /** What waiting on the book holds, if something does: a buy's escrow, a sale's locked shares. */
  holds: string | null;
  /** A plain sentence for whether it fills now, in part, or waits. */
  sentence: string;
}

/**
 * What a limit order is, before it is placed. The money line is the order at its limit (the engine's `cashAt`): a buy
 * pays at most that, a sale gets at least that, and what meets a better price costs or pays better. `cross` is how
 * much crosses at once (`crossing`), `null` while the book is unknown: the sentence then says what is true of any
 * order, that it fills at once against a price at least as good and what is left waits. `quote` is the server's price
 * for the part that crosses.
 */
export function previewOf(input: {
  side: OrderSide;
  outcome: OutcomeLabel;
  level: number;
  sizeMicro: bigint;
  cross: Crossing | null;
  quote: TradeQuoteJson | null;
}): OrderPreview {
  const { side, outcome, level, sizeMicro, cross, quote } = input;
  const price = levelText(level);
  const name = nameOf(outcome);
  const buy = side === 'buy';
  const cashMicro = cashAt(level, sizeMicro);
  const cashLabel = buy ? 'Most you pay' : 'Least you receive';
  const base = { cashLabel, cashMicro, feeMicro: 0n, holds: null };

  if (!cross) {
    return {
      ...base,
      fit: 'unknown',
      sentence: buy
        ? `Fills at once against any offer at ${price} or less. What is not filled waits on the book at ${price}.`
        : `Fills at once against any bid at ${price} or more. What is not filled waits on the book at ${price}.`,
    };
  }
  if (cross.ownYesLevel !== null) {
    const own = levelText(yesLevelOf(outcome, cross.ownYesLevel));
    return {
      ...base,
      fit: 'own',
      sentence: `This may trade with your own open order at ${own}, which the book refuses. Cancel that order first, or pick another price.`,
    };
  }

  const now = cross.nowMicro > sizeMicro ? sizeMicro : cross.nowMicro;
  const rest = sizeMicro - now;
  const feeMicro = now > 0n && quote ? BigInt(quote.feeMicro) : 0n;
  // The cash of what fills at once, from the quote: positive for a buy, negative for a sale.
  const forCash = quote ? ` for ${money(buy ? BigInt(quote.costMicro) : -BigInt(quote.costMicro))}` : '';
  const holds =
    rest === 0n
      ? null
      : buy
        ? `${money(cashAt(level, rest))} stays held while it waits, and comes back if you cancel.`
        : `${sharesText(rest, 2)} ${name} stay held for it while it waits, not for sale elsewhere.`;

  if (rest === 0n) {
    return {
      cashLabel,
      cashMicro,
      feeMicro,
      holds,
      fit: 'now',
      sentence: `Fills at once: ${sharesText(now, 2)} ${name}${forCash}.`,
    };
  }
  if (now === 0n) {
    return {
      cashLabel,
      cashMicro,
      feeMicro,
      holds,
      fit: 'rests',
      sentence: `Nothing fills at once. It waits on the book at ${price}, until someone ${buy ? 'sells' : 'buys'} at that price or you cancel.`,
    };
  }
  return {
    cashLabel,
    cashMicro,
    feeMicro,
    holds,
    fit: 'partly',
    sentence: `Fills ${sharesText(now, 2)} of ${sharesText(sizeMicro, 2)} ${name} at once${forCash}. The other ${sharesText(rest, 2)} wait on the book at ${price}.`,
  };
}

// ---------------------------------------------------------------------------
// After the order
// ---------------------------------------------------------------------------

/** How much of an order is filled, as a whole percent, for a bar. */
export function filledPercent(o: Pick<LimitOrderJson, 'sharesMicro' | 'filledMicro'>): number {
  const size = BigInt(o.sharesMicro);
  return size === 0n ? 0 : Number((BigInt(o.filledMicro) * 100n) / size);
}

/** A page's address as a path on this site, so that a link stays on whatever host the page is served from. */
export function pagePath(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return url;
  }
}

/** "Buy 25 YES at 42%". */
export function orderTitle(o: Pick<LimitOrderJson, 'side' | 'outcome' | 'sharesMicro' | 'limitLevel'>): string {
  return `${o.side === 'buy' ? 'Buy' : 'Sell'} ${sharesText(o.sharesMicro, 2)} ${nameOf(o.outcome)} at ${levelText(o.limitLevel)}`;
}

/** The order's state as a person reads it. */
export function stateText(o: Pick<LimitOrderJson, 'status' | 'closedFor' | 'filledMicro'>): string {
  if (o.status === 'filled') return 'Filled';
  if (o.status === 'cancelled') {
    return o.closedFor === 'resolved'
      ? 'Closed: the market resolved'
      : o.closedFor === 'voided'
        ? 'Closed: the market was voided'
        : o.closedFor === 'fill_cap'
          ? 'Rest not placed'
          : 'Cancelled';
  }
  return BigInt(o.filledMicro) > 0n ? 'Partly filled' : 'Open';
}

/** "Filled 10 of 25". */
export function filledText(o: Pick<LimitOrderJson, 'sharesMicro' | 'filledMicro'>): string {
  return `Filled ${sharesText(o.filledMicro, 2)} of ${sharesText(o.sharesMicro, 2)}`;
}

/**
 * What the fills so far moved: "Paid 4.30 $𝕚 so far" for a buy, "Received …" for a sale. `null` before any fill, and
 * while the server does not say (`settledMicro` is optional in the contract still).
 */
export function settledText(o: { side: OrderSide; filledMicro: string; settledMicro?: string }): string | null {
  if (o.settledMicro === undefined || BigInt(o.filledMicro) === 0n) return null;
  return `${o.side === 'buy' ? 'Paid' : 'Received'} ${money(o.settledMicro)} so far`;
}

/** What an open order still holds for what is left: a buy's escrow, a sale's locked shares; `null` for a closed one. */
export function holdsText(
  o: Pick<LimitOrderJson, 'side' | 'outcome' | 'status' | 'escrowMicro' | 'remainingMicro'>,
): string | null {
  if (o.status !== 'open') return null;
  return o.side === 'buy'
    ? `Holding ${money(o.escrowMicro)} for the rest`
    : `${sharesText(o.remainingMicro, 2)} ${nameOf(o.outcome)} held for the rest`;
}

/** What placing an order did, for the line under the button. */
export function placedText(result: LimitOrderResultJson): string {
  const { order: o, fill } = result;
  const name = nameOf(o.outcome);
  const buy = o.side === 'buy';
  const left = BigInt(o.remainingMicro);
  // What crossed at once: the fill's own size and cash, with its fee.
  const crossed = fill ? BigInt(fill.costMicro) : 0n;
  const fee = fill ? BigInt(fill.feeMicro) : 0n;
  const sharesDone = fill ? BigInt(fill.sharesMicro) : 0n;
  const filled = sharesDone < 0n ? -sharesDone : sharesDone;
  const withFee = fee > 0n ? ` (with a fee of ${money(fee)})` : '';
  let deal = '';
  if (fill && filled > 0n) {
    deal = `${buy ? 'Bought' : 'Sold'} ${sharesText(filled, 2)} ${name} for ${money(buy ? crossed + fee : -crossed - fee)}${withFee}.`;
    // The pairs the order closed (#218): paid 1 each, on top of the cost.
    const closed = BigInt(fill.redeemedPairsMicro ?? '0');
    if (closed > 0n) {
      const other = o.outcome === 'yes' ? 'NO' : 'YES';
      deal += ` It closed ${pairs(closed)} of your ${other} and returned ${money(BigInt(fill.redeemPayoutMicro ?? '0'))}.`;
    }
  }
  if (o.status === 'filled') return deal;
  if (o.status === 'cancelled') {
    // Cancelled at once: the rest was dropped (the order crossed more orders than one order may).
    return filled > 0n
      ? `${deal} The other ${sharesText(left, 2)} were not placed: it met more orders than one order may. Place them again.`
      : 'Nothing was placed.';
  }
  const waits = buy
    ? `${money(o.escrowMicro)} is held for it until it fills or you cancel.`
    : `${sharesText(left, 2)} ${name} are held for it until it fills or you cancel.`;
  return filled > 0n
    ? `${deal} The other ${sharesText(left, 2)} wait on the book at ${levelText(o.limitLevel)}. ${waits}`
    : `Order placed: ${sharesText(left, 2)} ${name} wait on the book at ${levelText(o.limitLevel)}. ${waits}`;
}

/** What cancelling did, from the order as it was just before: what came back, and what stays. */
export function cancelledText(before: LimitOrderJson): string {
  const filled = BigInt(before.filledMicro);
  const kept = filled > 0n ? ` The ${sharesText(filled, 2)} that filled stay yours.` : '';
  return before.side === 'buy'
    ? `Cancelled. ${money(before.escrowMicro)} is back in your balance.${kept}`
    : `Cancelled. ${sharesText(before.remainingMicro, 2)} ${nameOf(before.outcome)} are free to sell again.${kept}`;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** What the limit order codes mean to a person. The codes the order box already knows (`MESSAGES`) come in as `shared`. */
export const LIMIT_MESSAGES: Record<string, string> = {
  insufficient_balance: 'Not enough money. A buy holds its whole price until it fills or you cancel it.',
  insufficient_shares: 'You can only sell shares you hold that no open order is already offering.',
  limit_orders_unsupported: 'This market has no book, so it takes no limit orders.',
  self_cross: 'This would trade with one of your own open orders. Cancel it first, or pick another price.',
  too_many_orders: `You have ${MAX_OPEN_ORDERS} open orders in this market, the most it takes. Cancel one first.`,
  order_not_open: 'That order is already filled or cancelled.',
  too_many_fills: 'This would meet too many other orders at once. Try a smaller size.',
  market_closed: 'This market has stopped trading.',
};

/** What the API said when it refused: `ApiResult`'s failure. */
export interface Refusal {
  status: number;
  code: string | null;
  message: string | null;
  details: Record<string, unknown> | null;
}

/** A number of micro-shares in the refusal's details, as words ("1 share"), or `null`. */
function detailShares(details: Record<string, unknown> | null, key: string): string | null {
  const v = details?.[key];
  return typeof v === 'string' && /^\d{1,18}$/.test(v) ? sharesWord(v) : null;
}

/** The field a `validation_error` names, from its issues (`{ path, message }`). */
function invalidField(details: Record<string, unknown> | null): string | null {
  const issues = details?.issues;
  if (!Array.isArray(issues)) return null;
  const first = issues[0] as { path?: unknown } | undefined;
  return typeof first?.path === 'string' ? first.path : null;
}

/**
 * A refused order, as a sentence. `invalid_size` names the limit that was hit: the engine's smallest or largest order
 * when it says one, else the smallest, the only size the contract refuses with that code (fewer than 1 share). A
 * level outside the book is told as the book's range. Any other code the page has no sentence for gives the server's
 * message, and a plain "Something went wrong" only when there is none.
 */
export function refusalText(refusal: Refusal, shared: Record<string, string> = {}): string {
  const { status, code, message, details } = refusal;
  if (routeMissing(refusal)) return 'Limit orders are not open on this server yet.';
  if (status === 0) return 'Network error. Your order may or may not have gone through: check your open orders.';
  if (code === 'invalid_size') {
    const min = detailShares(details, 'minMicro');
    const max = detailShares(details, 'maxMicro');
    if (min) return `The smallest limit order is ${min}.`;
    if (max) return `The largest limit order is ${max}.`;
    return SMALLEST;
  }
  if (code === 'validation_error') {
    const field = invalidField(details);
    if (field === 'limitLevel') return `Pick a price from ${levelText(LEVELS.min)} to ${levelText(LEVELS.max)}.`;
    if (field === 'sharesMicro') return 'Enter the number of shares, at least 1.';
  }
  if (code && LIMIT_MESSAGES[code]) return LIMIT_MESSAGES[code];
  if (code && shared[code]) return shared[code];
  return message ?? 'Something went wrong.';
}
