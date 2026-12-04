import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { markets, restingOrders, type Market, type RestingOrder as RestingRow } from '@/db/schema';
import { leanOf, yesTicks, type Action, type Lean, type Outcome } from '@/lib/matching';
import { EngineError } from './errors';
import { lockMarket, readBoard, type Fill, type OrderVia } from './engine-core';
import { credit, lockAccounts, type Db, type Executor } from './ledger';
import { getMaker } from './makers';
import { openOrdersOf } from './resting-orders';

/**
 * Limit orders on a market whose maker is a book (issue #219, `specs/market-maker.md` section 9 step 8, `MONEY.md`):
 * placing and cancelling them, and what the book shows. A market has a book when its maker offers levels
 * (`makers/types.ts`); on any other market a limit order is refused (`limit_orders_unsupported`).
 *
 * The rules of matching are pure and live in `lib/matching.ts`; what an order and a book look like at the API is here.
 */

/** Whether a market with this maker has a book: a maker that offers levels takes limit orders; the LMSR does not. */
export function makerHasBook(maker: string): boolean {
  return getMaker(maker).levels !== undefined;
}

// ---------------------------------------------------------------------------
// what the API shows
// ---------------------------------------------------------------------------

export interface LimitOrderView {
  id: string;
  marketId: string;
  outcome: Outcome;
  side: Action;
  /** The price of `outcome` in whole percent, 1 to 99: a buy pays at most it, a sale takes at least it. */
  limitLevel: number;
  /** What was asked for. */
  sharesMicro: bigint;
  /** What is still to fill: kept when the order is cancelled, as what was never filled. */
  remainingMicro: bigint;
  /** `sharesMicro − remainingMicro`: what has been filled, at once or since. */
  filledMicro: bigint;
  /** The cash held for it while it is an open buy, in the market maker's account; 0 otherwise. */
  escrowMicro: bigint;
  status: 'open' | 'filled' | 'cancelled';
  /** Why a cancelled order is: its owner, the market ending, or the fill cap. */
  closedFor: 'user' | 'resolved' | 'voided' | 'fill_cap' | null;
  createdAt: Date;
  closedAt: Date | null;
}

export function presentLimitOrder(row: RestingRow): LimitOrderView {
  return {
    id: row.id,
    marketId: row.marketId,
    outcome: row.outcome,
    side: row.side,
    limitLevel: row.limitTicks,
    sharesMicro: row.sizeMicro,
    remainingMicro: row.remainingMicro,
    filledMicro: row.sizeMicro - row.remainingMicro,
    escrowMicro: row.escrowMicro,
    status: row.status,
    closedFor: row.closedFor,
    createdAt: row.createdAt,
    closedAt: row.closedAt,
  };
}

export interface LimitOrderInput {
  accountId: string;
  marketId: string;
  outcome: Outcome;
  side: Action;
  /** Positive micro-shares. */
  sharesMicro: bigint;
  /** Whole percent of `outcome`, 1 to 99. */
  limitLevel: number;
  idempotencyKey: string | null;
  via: OrderVia;
}

export interface PlacedLimitOrder {
  /** The order as it is after the part that crossed: open (rests), filled, or cancelled for the fill cap. */
  order: LimitOrderView;
  /** The part that crossed the book at once, as a market order's fill; `null` when nothing did. */
  fill: Fill | null;
  /** True when an `idempotencyKey` replay returned the original order. */
  replayed: boolean;
}

/**
 * Places a limit order: what crosses the book is filled at once, at the resting orders' and the maker's levels,
 * and what is left rests until it is filled or cancelled.
 *
 * NOT LIVE YET: this is the contract's first push (the shapes of `lib/api` are final, the engine behind them follows).
 */
export async function placeLimitOrder(_input: LimitOrderInput, _database: Db = getDb()): Promise<PlacedLimitOrder> {
  throw new Error('limit orders are not live yet');
}

/**
 * Cancels an open limit order of the account's: a buy gets its escrow back, a sale's shares are free again. Allowed
 * while the market is paused or closed for trading (not once it has ended: then every order is already cancelled).
 */
export async function cancelLimitOrder(
  accountId: string,
  orderId: string,
  database: Db = getDb(),
): Promise<LimitOrderView> {
  return database.transaction(async (tx) => {
    // The market's lock first, as every write to a market takes it; the order's market is read without a lock.
    const [found] = await tx
      .select({ marketId: restingOrders.marketId })
      .from(restingOrders)
      .where(and(eq(restingOrders.id, orderId), eq(restingOrders.accountId, accountId)));
    if (!found) throw new EngineError('not_found', `no limit order ${orderId}`);
    const market = await lockMarket(tx, found.marketId);
    // The owner and the maker, in id order, as an escrow moves between them.
    await lockAccounts(tx, [accountId, market.makerAccountId]);
    const [row] = await tx.select().from(restingOrders).where(eq(restingOrders.id, orderId)).for('update');
    if (!row || row.accountId !== accountId) throw new EngineError('not_found', `no limit order ${orderId}`);
    if (row.status !== 'open') {
      throw new EngineError('order_not_open', `limit order ${orderId} is ${row.status}`, { status: row.status });
    }
    if (row.escrowMicro > 0n) {
      await credit(tx, market.makerAccountId, -row.escrowMicro, 'escrow', { marketId: market.id });
      await credit(tx, accountId, row.escrowMicro, 'escrow', { marketId: market.id });
    }
    const [closed] = await tx
      .update(restingOrders)
      .set({ status: 'cancelled', closedFor: 'user', closedAt: new Date(), escrowMicro: 0n })
      .where(eq(restingOrders.id, orderId))
      .returning();
    return presentLimitOrder(closed);
  });
}

// ---------------------------------------------------------------------------
// the book's depth
// ---------------------------------------------------------------------------

export interface BookLevelView {
  /** The YES price in whole percent, 1 to 99, at which a counterparty's limit order starts to meet these shares. */
  level: number;
  /** Shares the maker offers at this level. */
  makerMicro: bigint;
  /** Shares in other accounts' resting orders at this level: a sum, never who. */
  othersMicro: bigint;
  /** Shares in the viewer's own resting orders at this level; 0 for anyone not signed in. */
  ownMicro: bigint;
}

export interface BookView {
  marketId: string;
  /** Whether the market takes limit orders: its maker is a book. */
  hasBook: boolean;
  /** Shares to buy YES with, cheapest first: sell-YES and buy-NO orders, and the maker's levels above its position. */
  asks: BookLevelView[];
  /** Shares to sell YES into, dearest first: buy-YES and sell-NO orders, and the maker's levels at or below it. */
  bids: BookLevelView[];
}

function clampLevel(level: bigint): number {
  return Number(level < 1n ? 1n : level > 99n ? 99n : level);
}

/**
 * A market's depth by level, in YES terms (a NO order is shown at the YES price it is the other side of), with the
 * maker's size and the others' apart and the viewer's own marked. Read, never written: a snapshot, under no lock.
 * A market without a book has no depth.
 */
export async function depthByLevel(
  ex: Executor,
  marketId: string,
  viewerAccountId: string | null = null,
): Promise<BookView> {
  const [market] = await ex.select().from(markets).where(eq(markets.id, marketId));
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  return bookOf(ex, market, viewerAccountId);
}

export async function bookOf(ex: Executor, market: Market, viewerAccountId: string | null): Promise<BookView> {
  const none: BookView = { marketId: market.id, hasBook: false, asks: [], bids: [] };
  const maker = getMaker(market.maker);
  if (!maker.levels) return none;
  const board = await readBoard(ex, market);
  const open = market.status === 'open' ? await openOrdersOf(ex, market.id) : [];

  const sides: Record<Lean, Map<number, BookLevelView>> = { ask: new Map(), bid: new Map() };
  const at = (lean: Lean, level: number): BookLevelView => {
    let row = sides[lean].get(level);
    if (!row) {
      row = { level, makerMicro: 0n, othersMicro: 0n, ownMicro: 0n };
      sides[lean].set(level, row);
    }
    return row;
  };
  // A maker's level sits at the first whole percent a counterparty's limit can reach it from: an ask at its price
  // rounded up (a buyer limited there pays it or less), a bid at its price rounded down.
  for (const level of maker.levels(board.state, 'up')) {
    at('ask', clampLevel((level.priceNum * 100n + level.priceDen - 1n) / level.priceDen)).makerMicro += level.sizeMicro;
  }
  for (const level of maker.levels(board.state, 'down')) {
    at('bid', clampLevel((level.priceNum * 100n) / level.priceDen)).makerMicro += level.sizeMicro;
  }
  for (const row of open) {
    const lean = leanOf(row.outcome, row.side);
    const level = at(lean, yesTicks(row.outcome, row.limitTicks));
    if (viewerAccountId !== null && row.accountId === viewerAccountId) level.ownMicro += row.remainingMicro;
    else level.othersMicro += row.remainingMicro;
  }
  const sorted = (lean: Lean, direction: 1 | -1) =>
    [...sides[lean].values()].sort((a, b) => direction * (a.level - b.level));
  return { marketId: market.id, hasBook: true, asks: sorted('ask', 1), bids: sorted('bid', -1) };
}
