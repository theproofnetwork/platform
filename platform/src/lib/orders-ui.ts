import { bonusPaidLine } from './daily-bonus';
import type { OutcomeLabel } from '@/components/market-types';
import { money, pairs, pct, shares as sharesText } from '@/lib/format';
import { parseAmount } from '@/lib/money';
import {
  cashAt,
  LEVELS,
  routeMissing,
  type BookJson,
  type LimitOrderJson,
  type LimitOrderResultJson,
  type OrderSide,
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
  /** About what that costs (a buy) or pays (a sale): each level's shares at its price, from the book the page has. */
  cashMicro: bigint;
  /** The YES level of an open order of the viewer's own that the order would reach, which the engine refuses. */
  ownYesLevel: number | null;
}

/**
 * How much of an order crosses the book at once, from the book's depth (`GET /markets/{id}/book`, in YES terms): the
 * order meets the other lean, a buy of YES or a sale of NO the asks, a sale of YES or a buy of NO the bids, best level
 * first, as far as its limit allows. The cash is an estimate from the same levels (shares at each level's price, the
 * maker's finer steps inside a level not seen), so a preview says "≈"; the order's own result is exact.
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
  let cash = 0n;
  for (const level of levels) {
    if (left === 0n) break;
    if (bid ? level.level > yesLevel : level.level < yesLevel) break;
    if (BigInt(level.ownMicro) > 0n) return { nowMicro: now, cashMicro: cash, ownYesLevel: level.level };
    const take = BigInt(level.makerMicro) + BigInt(level.othersMicro);
    const part = take < left ? take : left;
    now += part;
    cash += (part * BigInt(order.outcome === 'yes' ? level.level : 100 - level.level)) / 100n;
    left -= part;
  }
  return { nowMicro: now, cashMicro: cash, ownYesLevel: null };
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
  /** What waiting on the book holds, if something does: "On hold: 51.29 $𝕚" for a buy, the shares for a sale. */
  holds: string | null;
  /** One short line for whether it fills now, in part, or stays open. Estimates say "≈". */
  sentence: string;
}

/**
 * What a limit order is, before it is placed. The money line is the order at its limit (the engine's `cashAt`): a buy
 * pays at most that, a sale gets at least that. `cross` is how much crosses at once and about what that costs
 * (`crossing`, from the book the page already has: no request per keystroke), `null` while the book is unknown.
 */
export function previewOf(input: {
  side: OrderSide;
  outcome: OutcomeLabel;
  level: number;
  sizeMicro: bigint;
  cross: Crossing | null;
}): OrderPreview {
  const { side, outcome, level, sizeMicro, cross } = input;
  const price = levelText(level);
  const name = nameOf(outcome);
  const buy = side === 'buy';
  const cashMicro = cashAt(level, sizeMicro);
  const cashLabel = buy ? 'Most you pay' : 'Least you receive';
  const base = { cashLabel, cashMicro, holds: null };

  if (!cross) {
    return {
      ...base,
      fit: 'unknown',
      sentence: `${buy ? 'Buys' : 'Sells'} at ${price} or better; the rest stays open.`,
    };
  }
  if (cross.ownYesLevel !== null) {
    const own = levelText(yesLevelOf(outcome, cross.ownYesLevel));
    return {
      ...base,
      fit: 'own',
      sentence: `Would trade with your own open order at ${own}. Cancel it first or change the price.`,
    };
  }

  const now = cross.nowMicro > sizeMicro ? sizeMicro : cross.nowMicro;
  const rest = sizeMicro - now;
  const holds =
    rest === 0n ? null : buy ? `On hold: ${money(cashAt(level, rest))}` : `On hold: ${sharesText(rest, 2)} ${name}`;
  const forCash = ` for ≈${money(cross.cashMicro)}`;

  if (rest === 0n) {
    return {
      cashLabel,
      cashMicro,
      holds,
      fit: 'now',
      sentence: `Fills now: ${sharesText(now, 2)} ${name}${forCash}.`,
    };
  }
  if (now === 0n) {
    return { cashLabel, cashMicro, holds, fit: 'rests', sentence: `Stays open at ${price}.` };
  }
  return {
    cashLabel,
    cashMicro,
    holds,
    fit: 'partly',
    sentence: `Fills now: ${sharesText(now, 2)} of ${sharesText(sizeMicro, 2)} ${name}${forCash}. Rest open at ${price}.`,
  };
}

/** How far the book may move against a market order before the engine refuses it: 1% of the quoted cost. */
export const GUARD_TOLERANCE_PERCENT = 1n;

/**
 * The worst-price guard of a market order on a book market (its `maxCostMicro`): the quoted cost plus 1% of it. A buy
 * pays at most that; a sale (a negative cost) gets at least 99% of the quoted proceeds. A book that moved meanwhile
 * refuses the order (`slippage_exceeded`) instead of filling far worse than shown. A limit order needs none: its
 * limit price is the guard.
 */
export function bookGuard(quotedCostMicro: bigint): bigint {
  const abs = quotedCostMicro < 0n ? -quotedCostMicro : quotedCostMicro;
  return quotedCostMicro + (abs * GUARD_TOLERANCE_PERCENT + 99n) / 100n;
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

/** What an open order holds for what is left: a buy's escrow in money, a sale's locked shares; `null` once it is closed. */
export function holdsText(
  o: Pick<LimitOrderJson, 'side' | 'outcome' | 'status' | 'escrowMicro' | 'remainingMicro'>,
): string | null {
  if (o.status !== 'open') return null;
  return o.side === 'buy' ? money(o.escrowMicro) : `${sharesText(o.remainingMicro, 2)} ${nameOf(o.outcome)}`;
}

/** The average price of a fill in the outcome's own terms: its cash over its shares, as "57.4%". */
function averageText(cashMicro: bigint, sharesMicro: bigint): string {
  const cash = cashMicro < 0n ? -cashMicro : cashMicro;
  const shares = sharesMicro < 0n ? -sharesMicro : sharesMicro;
  return pct(shares === 0n ? 0 : Number((cash * 10_000n) / shares) / 10_000, true);
}

/**
 * What placing an order did, as a broker's ticket: "Filled: 100 YES, avg 57.6%. Fee 0.05 $𝕚.", or "Partially filled: 11.56
 * of 100 YES, avg 57.4%. Fee 0.05 $𝕚." and a second line "Open: 88.43 at 58%. On hold: 51.29 $𝕚.", or "Order placed:
 * 100 YES at 58%. On hold: 58.00 $𝕚." when nothing filled.
 */
export function placedText(result: LimitOrderResultJson): string {
  // The daily trading bonus the crossing part earned (#223), on a line of its own.
  const bonus = bonusPaidLine(result.fill?.dailyBonus);
  const text = placedTextOnly(result);
  return bonus
    ? `${text}
${bonus}`
    : text;
}

function placedTextOnly(result: LimitOrderResultJson): string {
  const { order: o, fill } = result;
  const name = nameOf(o.outcome);
  const left = BigInt(o.remainingMicro);
  const fee = fill ? BigInt(fill.feeMicro) : 0n;
  const sharesDone = fill ? BigInt(fill.sharesMicro) : 0n;
  const filled = sharesDone < 0n ? -sharesDone : sharesDone;
  const feeText = fee > 0n ? ` Fee ${money(fee)}.` : '';
  const avg = fill && filled > 0n ? averageText(BigInt(fill.costMicro), filled) : '';
  let closed = '';
  // The pairs the order closed (#218): paid 1 each, on top of the cost.
  const pairsClosed = fill ? BigInt(fill.redeemedPairsMicro ?? '0') : 0n;
  if (fill && pairsClosed > 0n) {
    closed = ` Closed ${pairs(pairsClosed)} of your ${o.outcome === 'yes' ? 'NO' : 'YES'}: ${money(BigInt(fill.redeemPayoutMicro ?? '0'))}.`;
  }
  const done = `${sharesText(filled, 2)} of ${sharesText(o.sharesMicro, 2)} ${name}, avg ${avg}.${feeText}${closed}`;
  if (o.status === 'filled') return `Filled: ${sharesText(filled, 2)} ${name}, avg ${avg}.${feeText}${closed}`;
  if (o.status === 'cancelled') {
    // Cancelled at once: the rest was dropped (the order met more resting orders than one order may).
    return filled > 0n
      ? `Partially filled: ${done}\nThe rest met too many orders and was not placed.`
      : 'Not placed: it would meet too many orders.';
  }
  const hold = o.side === 'buy' ? `On hold: ${money(o.escrowMicro)}.` : `On hold: ${sharesText(left, 2)} ${name}.`;
  return filled > 0n
    ? `Partially filled: ${done}\nOpen: ${sharesText(left, 2)} at ${levelText(o.limitLevel)}. ${hold}`
    : `Order placed: ${sharesText(left, 2)} ${name} at ${levelText(o.limitLevel)}. ${hold}`;
}

/** What cancelling did, from the order as it was just before. */
export function cancelledText(before: LimitOrderJson): string {
  return before.side === 'buy'
    ? `Cancelled. ${money(before.escrowMicro)} released.`
    : `Cancelled. ${sharesText(before.remainingMicro, 2)} ${nameOf(before.outcome)} released.`;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** What the limit order codes mean to a person. The codes the order box already knows (`MESSAGES`) come in as `shared`. */
export const LIMIT_MESSAGES: Record<string, string> = {
  insufficient_balance: 'Not enough money. A limit buy puts its cost on hold until it fills or you cancel it.',
  insufficient_shares: 'You can only sell shares that are not on hold for another open order.',
  limit_orders_unsupported: 'This market has no book, so it takes no limit orders.',
  self_cross: 'This would fill against one of your own open orders. Cancel it or pick another price.',
  order_not_open: 'That order is already filled or cancelled.',
  too_many_fills: 'This would fill against too many orders at once. Try a smaller size.',
  would_cross: 'This would fill now, and a post-only order must rest. Pick a price away from the best bid and ask.',
  fok_unfilled: 'The book cannot fill the whole order now, so nothing was filled.',
  market_closed: 'This market has stopped trading.',
};

/** What the API said when it refused: `ApiResult`'s failure. */
export interface Refusal {
  status: number;
  code: string | null;
  message: string | null;
  details: Record<string, unknown> | null;
}

/** The field a `validation_error` names, from its issues (`{ path, message }`). */
function invalidField(details: Record<string, unknown> | null): string | null {
  const issues = details?.issues;
  if (!Array.isArray(issues)) return null;
  const first = issues[0] as { path?: unknown } | undefined;
  return typeof first?.path === 'string' ? first.path : null;
}

/**
 * A refused order, as a sentence. There is no smallest or largest order any more: `invalid_size` means a size that is
 * not a positive number. A level outside the book is told as the book's range. Any other code the page has no
 * sentence for gives the server's message, and a plain "Something went wrong" only when there is none.
 */
export function refusalText(refusal: Refusal, shared: Record<string, string> = {}): string {
  const { status, code, message, details } = refusal;
  if (routeMissing(refusal)) return 'Limit orders are not open on this server yet.';
  if (status === 0) return 'Network error. Your order may or may not have gone through: check your open orders.';
  if (code === 'invalid_size') return 'Enter the number of shares you want, more than 0.';
  if (code === 'validation_error') {
    const field = invalidField(details);
    if (field === 'limitLevel') return `Pick a price from ${levelText(LEVELS.min)} to ${levelText(LEVELS.max)}.`;
    if (field === 'sharesMicro') return 'Enter the number of shares you want, more than 0.';
  }
  if (code && LIMIT_MESSAGES[code]) return LIMIT_MESSAGES[code];
  if (code && shared[code]) return shared[code];
  return message ?? 'Something went wrong.';
}
