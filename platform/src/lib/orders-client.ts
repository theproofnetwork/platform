import type { TimelinePreview, TimelineRequest, TimelineSnapshot } from './timeline-ticket';
import type { OutcomeLabel } from '@/components/market-types';

/**
 * The browser's side of limit orders on a market with a book (issue #219, `specs/market-maker.md` sections 4 and 9
 * step 8): the shapes of the API, the calls, and the few numbers the engine owns. Client-safe: no server imports.
 *
 * **This is the one file that knows the engine's contract.** It follows the limit orders engine at commit 032530b9 of
 * `claude/219-limit-orders` (`server/api/schemas.ts`, "limit orders and the book"; `server/limit-orders.ts`). The
 * pure helpers in `lib/orders-ui.ts` and the components read nothing else, so a change of the contract is a change here.
 *
 * What the engine decides, and the UI only shows:
 * - A price is a **level**: a whole percent of the outcome traded, 1 to 99 (`LEVELS`). A NO order at level `n` is the
 *   other side of a YES order at `100 − n`. The unit is one constant: if the book's steps become 0.1%, `perCredit`
 *   becomes 1000 and the range 1 to 999, and nothing else here changes.
 * - An order is a **buy** or a **sale** (`side`) of **yes** or **no** shares (`outcome`) at a limit level or better.
 *   What crosses the book is filled at once, each fill at the price of what it meets; what is left rests.
 * - An open buy holds `⌈level × shares / perCredit⌉` in escrow (its price, at the limit); an open sale locks its shares.
 *   Cancelling gives both back.
 */

// ---------------------------------------------------------------------------
// What the engine owns (`lib/matching.ts`). STAND-INS: that file is on the engine's branch, not on main yet. When it
// is, replace this block by an import of `cashAt` and read `LEVELS` from
// `MIN_TICKS`, `MAX_TICKS` and `TICKS_PER_CREDIT`. `tests/unit/orders-ui.test.ts` keeps the numbers (F-219-orders-ui).
// ---------------------------------------------------------------------------

/**
 * The price grid of a book: `perCredit` levels make one credit, so a level is `level / perCredit` credits a share
 * and `level × 100 / perCredit` percent. 1% steps today (levels 1 to 99); 0.1% would be 1000 with 1 to 999.
 */
export const LEVELS = { perCredit: 100, min: 1, max: 99 } as const;

/** What `micro` shares at `level` cost, in micro-units, rounded up (the engine's cash for an order, its escrow and all). */
export function cashAt(level: number, micro: bigint): bigint {
  const per = BigInt(LEVELS.perCredit);
  return (BigInt(level) * micro + per - 1n) / per;
}

// ---------------------------------------------------------------------------
// Shapes (`server/api/schemas.ts`)
// ---------------------------------------------------------------------------

export type OrderSide = 'buy' | 'sell';
export type OrderStatus = 'open' | 'filled' | 'cancelled';
/** Why a cancelled order was cancelled: its owner, the market ending, or its rest dropped at the cap on fills. */
export type ClosedFor = 'user' | 'resolved' | 'voided' | 'fill_cap';

export interface LimitOrderRequest {
  outcome: OutcomeLabel;
  side: OrderSide;
  /** Positive micro-shares, as a decimal string. */
  sharesMicro: string;
  limitLevel: number;
}

/** `LimitOrder`: money and shares as decimal strings (micro-units), times as ISO strings. */
export interface LimitOrderJson {
  id: string;
  marketId: string;
  outcome: OutcomeLabel;
  side: OrderSide;
  limitLevel: number;
  /** What was asked for. */
  sharesMicro: string;
  /** What is still to fill; a cancelled order keeps what it never filled. */
  remainingMicro: string;
  /** `sharesMicro − remainingMicro`: filled at once or since. */
  filledMicro: string;
  /** What an open buy holds, `"0"` for a sale and for an order that is no longer open. */
  escrowMicro: string;
  status: OrderStatus;
  closedFor: ClosedFor | null;
  createdAt: string;
  closedAt: string | null;
}

/**
 * `MyLimitOrder`: an order with its market. The problem's title and the cash the fills moved so far are not in the
 * contract yet; they are optional here and shown when the server sends them (asked of the engine).
 */
export interface MyLimitOrderJson extends LimitOrderJson {
  marketSlug: string;
  marketLabel: string;
  marketUrl: string;
  /** Asked: the problem the market belongs to, as a position has it. */
  problemTitle?: string;
  /** Asked: the cash of the fills so far, without the fee: paid for a buy, received for a sale. */
  settledMicro?: string;
}

/** What crossed the book at once (the part of `Fill` the page reads). */
export interface FillJson {
  /** The shares that crossed: positive for a buy, negative for a sale, as a market order's. */
  sharesMicro: string;
  /** For the part that crossed, without the fee: positive is paid, negative is received. */
  costMicro: string;
  feeMicro: string;
  redeemedPairsMicro?: string;
  redeemPayoutMicro?: string;
}

/** `LimitOrderResult`: 201 for a new order, 200 for an idempotent retry. */
export interface LimitOrderResultJson {
  order: LimitOrderJson;
  fill: FillJson | null;
  replayed: boolean;
}

export interface BookLevelJson {
  /** The YES price in levels at which a counterparty's limit order starts to meet these shares. */
  level: number;
  makerMicro: string;
  /** Other accounts' resting orders: a sum, never who. */
  othersMicro: string;
  /** The viewer's own, `"0"` when signed out. */
  ownMicro: string;
}

/** `Book`: the depth by level, in YES terms. Asks cheapest first, bids dearest first. */
export interface BookJson {
  marketId: string;
  hasBook: boolean;
  asks: BookLevelJson[];
  bids: BookLevelJson[];
}

/** What a quote says of a trade of some size (the part of `Quote` the page reads). */
export interface TradeQuoteJson {
  costMicro: string;
  feeMicro: string;
}

/** The result of a call: the value, or the API's refusal in the shape of `{ error: { code, message, details } }`. */
export type ApiResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: string | null; message: string | null; details: Record<string, unknown> | null };

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

async function call<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  options: { body?: unknown; signal?: AbortSignal; credentials?: RequestCredentials } = {},
): Promise<ApiResult<T>> {
  try {
    const res = await fetch(path, {
      method,
      credentials: options.credentials ?? 'same-origin',
      headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
    const json = await res.json().catch(() => null);
    if (res.ok) return { ok: true, value: json as T };
    const error = (json as { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null)
      ?.error;
    return {
      ok: false,
      status: res.status,
      code: error?.code ?? (res.status === 401 ? 'unauthorized' : null),
      message: error?.message ?? null,
      details: error?.details ?? null,
    };
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    // A network failure: no status. The caller says the order may or may not have gone through.
    return { ok: false, status: 0, code: null, message: null, details: null };
  }
}

/** Places a limit order; `idempotencyKey` makes a retry of the same order return the first one. */
export function placeLimitOrder(marketId: string, order: LimitOrderRequest, idempotencyKey: string) {
  return call<LimitOrderResultJson>('POST', `/api/v1/markets/${marketId}/limit-orders`, {
    body: { ...order, idempotencyKey },
  });
}

export function fetchTimelineSnapshot(marketId: string, signal?: AbortSignal) {
  return call<TimelineSnapshot>('GET', `/api/v1/markets/${marketId}/order-preview`, { signal });
}

export function previewTimeline(marketId: string, order: TimelineRequest, signal?: AbortSignal) {
  return call<TimelinePreview>('POST', `/api/v1/markets/${marketId}/order-preview`, { body: order, signal });
}

export function confirmTimeline(marketId: string, quote: TimelinePreview, idempotencyKey: string) {
  const maxTotalMicro = (BigInt(quote.costMicro) + BigInt(quote.feeMicro)).toString();
  return call<FillJson>('POST', `/api/v1/markets/${marketId}/orders`, {
    body: {
      outcome: quote.outcome,
      sharesMicro: quote.side === 'buy' ? quote.sharesMicro : `-${quote.sharesMicro}`,
      maxCostMicro: maxTotalMicro,
      maxTotalMicro,
      idempotencyKey,
    },
  });
}

/** Takes back one of the viewer's open orders: a buy's escrow goes back to the balance, a sale's shares are free again. */
export function cancelLimitOrder(orderId: string) {
  return call<LimitOrderJson>('DELETE', `/api/v1/limit-orders/${orderId}`);
}

/** The viewer's own open orders in one market, newest first, all pages (an account has at most 20 open in a market). */
export async function listOpenOrders(
  filter: { marketId?: string } = {},
  signal?: AbortSignal,
): Promise<ApiResult<MyLimitOrderJson[]>> {
  const items: MyLimitOrderJson[] = [];
  let cursor: string | null = null;
  // More pages than any account has orders; a stop for a server that never ends the list.
  for (let page = 0; page < 20; page++) {
    const query = new URLSearchParams({ status: 'open', limit: '100' });
    if (filter.marketId) query.set('market', filter.marketId);
    if (cursor) query.set('cursor', cursor);
    const r: ApiResult<{ items: MyLimitOrderJson[]; nextCursor: string | null }> = await call(
      'GET',
      `/api/v1/me/limit-orders?${query}`,
      { signal },
    );
    if (!r.ok) return r;
    items.push(...r.value.items);
    cursor = r.value.nextCursor;
    if (!cursor) break;
  }
  return { ok: true, value: items };
}

/** A market's depth by level; public. */
export function getBook(marketId: string, signal?: AbortSignal) {
  return call<BookJson>('GET', `/api/v1/markets/${marketId}/book`, { signal });
}

/**
 * What a trade of `sharesMicro` (negative sells) would cost now, as a market order: the whole walk of the book, fee
 * apart. The part of a limit order that crosses at once is exactly such a trade, so this is its cash.
 */
export function quoteTrade(marketId: string, outcome: OutcomeLabel, sharesMicro: bigint, signal?: AbortSignal) {
  return call<TradeQuoteJson>('POST', `/api/v1/markets/${marketId}/quote`, {
    body: { outcome, sharesMicro: sharesMicro.toString() },
    signal,
    credentials: 'omit',
  });
}

/**
 * Whether a refusal means the route does not exist on this server (yet): the UI says less, it does not fail. A missing
 * route answers with the framework's own 404 page, which has no error code; the API's own 404 (`not_found`) has one.
 */
export function routeMissing(refusal: { status: number; code: string | null }): boolean {
  return (
    refusal.code === 'method_not_allowed' ||
    ((refusal.status === 404 || refusal.status === 405 || refusal.status === 501) && refusal.code === null)
  );
}
