import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import {
  accounts,
  markets,
  orders,
  outcomes,
  positions,
  restingOrders,
  type Market,
  type RestingOrder as RestingRow,
} from '@/db/schema';
import { tradingBarred } from '@/lib/staff';
import { tradeFeeMicro } from '@/lib/fee';
import {
  MAX_FILLS_PER_ORDER,
  SelfCrossError,
  cashAt,
  isValidTicks,
  leanOf,
  makerTotal,
  planOrder,
  yesTicks,
  type Action,
  type Lean,
  type Outcome,
  type Plan,
} from '@/lib/matching';
import { pairsIn, redeemedBy, redeemPays, type Held } from '@/lib/redeem';
import { realLevelsOfBook } from '@/lib/reference-price';
import { EngineError } from './errors';
import * as events from './events';
import { depthSource, fadeMarket, runFade } from './book-fade';
import { marketColumns, orderColumns, referenceAfter, setDepthSource, storeReference, tradeYes } from './reference';
import {
  heldOf,
  lockMarket,
  outcomeIndex,
  readBoard,
  requireBalance,
  requireHeld,
  requireTradable,
  requireTradingAccount,
  requireUndecided,
  sideOf,
  type Board,
  type Fill,
  type OrderVia,
} from './engine-core';
import { credit, lockAccounts, type Db, type Executor } from './ledger';
import { getMaker } from './makers';
import { participate, takenPartAt } from './participants';
import { lockedSharesOf, matchView, openOrdersOf } from './resting-orders';
import { getTradeFeeBps } from './settings';
import { bonusOfFill, recordTradingDays } from './trading-days';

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
  closedFor: 'user' | 'resolved' | 'voided' | null;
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
  /** How long what does not cross lives (issue #219): `GTC` rests (the default), `IOC` is cancelled, `FOK` is refused unless all of it crosses. */
  timeInForce?: TimeInForce;
  /** Refuse an order that would cross, so that it only ever rests (`would_cross`). */
  postOnly?: boolean;
  idempotencyKey: string | null;
  via: OrderVia;
}

export type TimeInForce = 'GTC' | 'IOC' | 'FOK';

export interface PlacedLimitOrder {
  /** The order as it is after the part that crossed: open (rests), filled, or cancelled for the fill cap. */
  order: LimitOrderView;
  /** The part that crossed the book at once, as a market order's fill; `null` when nothing did. */
  fill: Fill | null;
  /** True when an `idempotencyKey` replay returned the original order. */
  replayed: boolean;
}

/**
 * Places a limit order: what crosses the book is filled at once, at the price of each resting order and level it meets,
 * and what is left rests until it is filled, cancelled or the market ends. Refused on a market whose maker has no levels.
 */
export async function placeLimitOrder(input: LimitOrderInput, database: Db = getDb()): Promise<PlacedLimitOrder> {
  try {
    const placed = await runLimitOrder(input, database);
    if (!placed.replayed) events.log('order.placed', { accountId: input.accountId, marketId: input.marketId });
    return placed;
  } catch (err) {
    // Two retries raced past the in-transaction check: the loser returns the winner's order.
    if (input.idempotencyKey && isUniqueViolation(err)) {
      const [prev] = await database
        .select()
        .from(restingOrders)
        .where(
          and(eq(restingOrders.accountId, input.accountId), eq(restingOrders.idempotencyKey, input.idempotencyKey)),
        );
      if (prev) return replayOf(prev, input);
    }
    throw err;
  }
}

function replayOf(prev: RestingRow, input: LimitOrderInput): PlacedLimitOrder {
  const same =
    prev.marketId === input.marketId &&
    prev.outcome === input.outcome &&
    prev.side === input.side &&
    prev.sizeMicro === input.sharesMicro &&
    prev.limitTicks === input.limitLevel;
  if (!same) throw new EngineError('idempotency_conflict', 'this key was used for another order');
  return { order: presentLimitOrder(prev), fill: null, replayed: true };
}

async function runLimitOrder(input: LimitOrderInput, database: Db): Promise<PlacedLimitOrder> {
  // Any positive size, as for a market order: the bound is the one the makers can price exactly.
  if (input.sharesMicro < 1n || input.sharesMicro > MAX_TRADE_MICRO) {
    throw new EngineError('invalid_size', `an order is from 1 to ${MAX_TRADE_MICRO} micro-shares`, {
      sharesMicro: input.sharesMicro.toString(),
    });
  }
  if (input.postOnly && input.timeInForce && input.timeInForce !== 'GTC') {
    throw new EngineError(
      'invalid_size',
      'a post-only order rests, so it cannot be immediate-or-cancel or fill-or-kill',
    );
  }
  if (!isValidTicks(input.limitLevel)) {
    throw new EngineError('invalid_size', 'a limit level is a whole percent from 1 to 99');
  }
  return database.transaction(async (tx) => {
    // The lock that makes concurrent orders correct, as for a trade: it serializes this market only.
    const market = await lockMarket(tx, input.marketId);
    if (input.idempotencyKey) {
      const [prev] = await tx
        .select()
        .from(restingOrders)
        .where(
          and(eq(restingOrders.accountId, input.accountId), eq(restingOrders.idempotencyKey, input.idempotencyKey)),
        );
      if (prev) return replayOf(prev, input);
    }
    requireTradable(market, new Date());
    await requireUndecided(tx, market);
    const board = await readBoard(tx, market);
    if (!board.maker.levels) {
      throw new EngineError(
        'limit_orders_unsupported',
        `market ${market.id} has no book: its market maker takes market orders only`,
      );
    }
    const result = await bookTrade(tx, {
      accountId: input.accountId,
      market,
      board,
      order: {
        outcome: input.outcome,
        action: input.side,
        sizeMicro: input.sharesMicro,
        limitTicks: input.limitLevel,
      },
      rest: {
        idempotencyKey: input.idempotencyKey,
        timeInForce: input.timeInForce ?? 'GTC',
        postOnly: input.postOnly ?? false,
      },
      maxCostMicro: null,
      idempotencyKey: null,
      via: input.via,
    });
    return { order: presentLimitOrder(result.rested!), fill: result.fill, replayed: false };
  });
}

// ---------------------------------------------------------------------------
// walking the book
// ---------------------------------------------------------------------------

/**
 * The least an order may rest with: 0.01 share (#219 review). Dust protection, not a size limit: without it, 1001
 * orders of one micro-share at one price would stop every market order through that price (`too_many_fills`).
 */
export const MIN_REST_MICRO = 10_000n;

/** The largest order the makers can price exactly (they price in numbers): as for a trade, 2^53 − 1 micro-shares. */
const MAX_TRADE_MICRO = BigInt(Number.MAX_SAFE_INTEGER);

/** An order against the book, in the incoming order's own terms. */
export interface BookOrder {
  outcome: Outcome;
  action: Action;
  /** Positive micro-shares. */
  sizeMicro: bigint;
  /** Whole ticks of `outcome`, or `null` for a market order, which takes any price. */
  limitTicks: number | null;
}

interface Walk {
  plan: Plan;
  /** The ordinal of the order's outcome. */
  index: number;
  /** What the maker's part moves, signed as the order's trade is: positive for a buy. */
  makerSharesMicro: bigint;
  priceBefore: number;
  priceAfter: number;
  /** What the maker's part costs, signed as a trade's cost is: rounded once, in its favour. */
  makerCostMicro: bigint;
  /** The order's cash for what crossed, signed as `Quote.costMicro` is, without the fee. */
  costMicro: bigint;
  /** What its shares of its outcome change by, signed. */
  sharesMicro: bigint;
}

/**
 * What an order does against the open orders and the maker's levels, priced: the plan of `lib/matching.ts`, with the
 * maker's part priced once, for all its steps together (the maker's cost depends on its position alone, and rounds
 * once, in its favour, as a trade's does), and the resting orders' cash exact. Writes nothing.
 */
function walkBook(board: Board, open: readonly RestingRow[], accountId: string, order: BookOrder): Walk {
  const walk = walkOnce(board, open, accountId, order);
  if (walk.plan.stopped !== 'cap') return walk;
  // Past the guard, orders below the resting minimum are passed over (none rest since it exists; older dust may).
  const real = open.filter((o) => o.remainingMicro >= MIN_REST_MICRO);
  return real.length === open.length ? walk : walkOnce(board, real, accountId, order);
}

function walkOnce(board: Board, open: readonly RestingRow[], accountId: string, order: BookOrder): Walk {
  const { maker } = board;
  const index = board.rows.findIndex((r) => r.label === order.outcome);
  if (index < 0 || !maker.levels) throw new EngineError('invalid_market', 'this market has no book');
  const direction = leanOf(order.outcome, order.action) === 'bid' ? 'up' : 'down';
  let plan: Plan;
  try {
    plan = planOrder(
      {
        accountId,
        outcome: order.outcome,
        action: order.action,
        sizeMicro: order.sizeMicro,
        limitTicks: order.limitTicks,
      },
      open.map(matchView),
      maker.levels(board.state, direction),
    );
  } catch (err) {
    if (err instanceof SelfCrossError) {
      throw new EngineError(
        'self_cross',
        'this order would trade with one of your own resting orders: cancel it first, or choose another price',
        { orderId: err.orderId },
      );
    }
    throw err;
  }
  const sign = order.action === 'buy' ? 1n : -1n;
  const makerShares = sign * makerTotal(plan);
  let makerCostMicro = 0n;
  let priceBefore = maker.prices(board.state)[index];
  let priceAfter = priceBefore;
  if (makerShares !== 0n) {
    let priced;
    try {
      priced = maker.quote(board.state, index, makerShares);
    } catch (err) {
      // The maker refuses the piece of the order it was asked to price; the order is what the caller sent, so say its size.
      if (err instanceof EngineError && err.code === 'invalid_size' && err.details) {
        throw new EngineError(err.code, err.message, {
          ...err.details,
          sharesMicro: (sign * order.sizeMicro).toString(),
        });
      }
      throw err;
    }
    makerCostMicro = priced.costMicro;
    priceBefore = priced.priceBefore;
    priceAfter = priced.priceAfter;
  }
  let costMicro = makerCostMicro;
  for (const step of plan.steps) if (step.kind === 'order') costMicro -= step.legs.takerBalanceMicro;
  return {
    plan,
    index,
    makerSharesMicro: makerShares,
    makerCostMicro,
    priceBefore,
    priceAfter,
    costMicro,
    sharesMicro: sign * plan.filledMicro,
  };
}

type OrderStep = Extract<Plan['steps'][number], { kind: 'order' }>;

const ordersOnly = (plan: Plan): OrderStep[] => plan.steps.filter((s): s is OrderStep => s.kind === 'order');

/** What a market order must have met when it is done: all of it, within the fill cap. */
function requireWhole(board: Board, walk: Walk, order: BookOrder): void {
  if (walk.plan.stopped === 'cap') {
    throw new EngineError(
      'too_many_fills',
      `this order would meet more than ${MAX_FILLS_PER_ORDER} resting orders: place it in smaller parts`,
      { maxFills: MAX_FILLS_PER_ORDER },
    );
  }
  if (walk.plan.remainingMicro > 0n) {
    // Past the end of the book the maker's own refusal says how much it still takes and where that ends (clause 5).
    board.maker.quote(board.state, walk.index, (order.action === 'buy' ? 1n : -1n) * order.sizeMicro);
    throw new EngineError('invalid_size', 'the book has nothing more to offer that far: it ends at 99% and 1%', {
      sharesMicro: order.sizeMicro.toString(),
      availableMicro: walk.plan.filledMicro.toString(),
    });
  }
}

/** What an account holds free of one market: its position less what its open sales hold. */
function freeOf(held: Held, locked: Held): Held {
  return { yes: held.yes - locked.yes, no: held.no - locked.no };
}

/** Price a market order against the book: the quote of `engine.quote` for a market whose maker has levels. Writes nothing. */
export async function bookQuote(
  ex: Executor,
  market: Market,
  board: Board,
  accountId: string | null,
  outcomeId: string,
  sharesMicro: bigint,
) {
  if (sharesMicro === 0n) throw new EngineError('invalid_size', 'a trade of zero shares is not a trade');
  const index = outcomeIndex(board, outcomeId, market.id);
  const side = sideOf(board, index);
  const order: BookOrder = {
    outcome: side,
    action: sharesMicro > 0n ? 'buy' : 'sell',
    sizeMicro: sharesMicro > 0n ? sharesMicro : -sharesMicro,
    limitTicks: null,
  };
  if (order.sizeMicro > MAX_TRADE_MICRO) {
    throw new EngineError('invalid_size', `a trade is at most ${MAX_TRADE_MICRO} micro-shares`);
  }
  const open = await openOrdersOf(ex, market.id);
  // Anyone not signed in meets every order; a signed-in account is told when it would meet its own.
  const walk = walkBook(board, open, accountId ?? NOBODY, order);
  requireWhole(board, walk, order);
  if (walk.costMicro === 0n) {
    throw new EngineError('invalid_size', 'too small a trade: it would cost 0 $𝕚', {
      sharesMicro: sharesMicro.toString(),
    });
  }
  const feeMicro = tradeFeeMicro(walk.sharesMicro, walk.costMicro, await getTradeFeeBps(ex));
  let pairsMicro = 0n;
  if (accountId) {
    const rows = await ex
      .select({ outcomeId: positions.outcomeId, sharesMicro: positions.sharesMicro })
      .from(positions)
      .where(
        and(
          eq(positions.accountId, accountId),
          inArray(
            positions.outcomeId,
            board.rows.map((r) => r.id),
          ),
        ),
      );
    const held = heldOf(board, rows);
    const free = freeOf(held, lockedSharesOf(open, accountId));
    requireHeld(free[side], sharesMicro);
    pairsMicro = redeemedBy(free, side, sharesMicro);
  }
  const end = board.maker.limit?.(board.state, index, order.action);
  return {
    marketId: market.id,
    outcomeId: board.rows[index].id,
    outcomeLabel: board.rows[index].label,
    sharesMicro,
    costMicro: walk.costMicro,
    feeMicro,
    priceBefore: walk.priceBefore,
    priceAfter: walk.priceAfter,
    redeemedPairsMicro: pairsMicro,
    redeemPayoutMicro: redeemPays(pairsMicro),
    // What the maker alone still takes in one order of this kind (`MarketMaker.limit`); resting orders only add to it.
    maxSharesMicro: end ? end.sharesMicro : null,
  };
}

/** An account id no one has: a quote asked for without credentials meets every resting order. */
const NOBODY = '00000000-0000-0000-0000-000000000000';

// ---------------------------------------------------------------------------
// filling against the book
// ---------------------------------------------------------------------------

export interface BookTradeInput {
  accountId: string;
  /** The market, locked by the caller (`lockMarket`), open and tradable. */
  market: Market;
  board: Board;
  order: BookOrder;
  /** A limit order: what does not cross rests, and its idempotency key is on the resting row. `null`: a market order. */
  rest: { idempotencyKey: string | null; timeInForce?: TimeInForce; postOnly?: boolean } | null;
  /** A market order's slippage limit, signed as `Quote.costMicro`. */
  maxCostMicro: bigint | null;
  /** A market order's key, on its `orders` row. */
  idempotencyKey: string | null;
  via: OrderVia;
}

export interface BookTradeResult {
  /** What the order did at once, as a market order's fill; `null` when nothing crossed. */
  fill: Fill | null;
  /** A limit order's row: open, filled, or cancelled for the fill cap. */
  rested: RestingRow | null;
}

const empty = (): Held => ({ yes: 0n, no: 0n });

/**
 * One order against a market with a book, in the caller's transaction: the plan of `lib/matching.ts` carried out, with
 * every account it touches paid and every share moved, the pairs closed at 1 each (`MONEY.md`).
 *
 * **Lock order.** The caller holds the market's lock. Here: every account the order meets, with the order's own and
 * the maker's, in id order in one statement (`lockAccounts`); then those accounts' positions in this market, ordered by
 * account and outcome. The resting orders that are met are read under the market's lock, so they cannot change before
 * the accounts are locked.
 *
 * The incoming order pays the fee on the cash of what it fills; a resting order never pays one. Each resting order
 * filled gets a row of `orders` of its own (with `resting_order_id`), which the tape leaves out.
 */
export async function bookTrade(tx: Executor, input: BookTradeInput): Promise<BookTradeResult> {
  const { market, board, accountId, order, rest } = input;
  // A banned account is refused first, whatever the size: as for the other markets, which lock the account before pricing.
  const [who] = await tx.select().from(accounts).where(eq(accounts.id, accountId));
  requireTradingAccount(who, accountId);
  if (order.sizeMicro <= 0n || order.sizeMicro > MAX_TRADE_MICRO) {
    throw new EngineError('invalid_size', `an order is from 1 to ${MAX_TRADE_MICRO} micro-shares`);
  }
  const open = await openOrdersOf(tx, market.id);
  let walk = walkBook(board, open, accountId, order);
  // A limit order whose crossing part would cost 0 (a few micro-shares) does not cross: it rests whole (#219 review).
  if (
    rest !== null &&
    rest.timeInForce !== 'IOC' &&
    rest.timeInForce !== 'FOK' &&
    !rest.postOnly &&
    walk.plan.filledMicro > 0n &&
    walk.costMicro === 0n
  ) {
    walk = {
      ...walk,
      plan: { ...walk.plan, steps: [], filledMicro: 0n, remainingMicro: order.sizeMicro, fills: 0, stopped: 'limit' },
      makerSharesMicro: 0n,
      makerCostMicro: 0n,
      costMicro: 0n,
      sharesMicro: 0n,
      priceAfter: walk.priceBefore,
    };
  }
  const { plan } = walk;
  if (rest === null) requireWhole(board, walk, order);
  // The guard on one transaction: an order that would meet more is refused whole, never cut short (no rest on a crossing book).
  if (plan.stopped === 'cap') {
    throw new EngineError(
      'too_many_fills',
      `this order would meet more than ${MAX_FILLS_PER_ORDER} resting orders: place it in smaller parts`,
      {
        maxFills: MAX_FILLS_PER_ORDER,
      },
    );
  }
  // Time in force and post only (issue #219), refused before anything is written: an order that is not allowed to cross
  // must not, and one that must fill whole must.
  if (rest?.postOnly && plan.filledMicro > 0n) {
    throw new EngineError('would_cross', 'this order would trade now; post-only orders only rest', {
      sharesMicro: plan.filledMicro.toString(),
    });
  }
  if (rest?.timeInForce === 'FOK' && plan.remainingMicro > 0n) {
    throw new EngineError('fok_unfilled', 'the book cannot fill all of this order now; nothing was done', {
      fillableMicro: plan.filledMicro.toString(),
    });
  }
  // What of a limit order is left rests; an immediate-or-cancel order's is cancelled instead.
  const ioc = rest?.timeInForce === 'IOC';
  const restMicro = rest !== null && !ioc ? plan.remainingMicro : 0n;
  const droppedMicro = ioc ? plan.remainingMicro : 0n;
  if (restMicro > 0n && restMicro < MIN_REST_MICRO) {
    throw new EngineError('invalid_size', 'an order that rests is at least 0.01 share', {
      sharesMicro: restMicro.toString(),
      minRestMicro: MIN_REST_MICRO.toString(),
    });
  }
  const crossed = plan.filledMicro > 0n;
  // Dust: shares for nothing, or sold for nothing, only clutter the tape (issue #48).
  if (crossed && walk.costMicro === 0n) {
    throw new EngineError('invalid_size', 'too small a trade: it would cost 0 $𝕚', {
      sharesMicro: plan.filledMicro.toString(),
    });
  }

  const steps = ordersOnly(plan);
  const owners = [...new Set(steps.map((s) => s.order.accountId))];
  const locked = await lockAccounts(tx, [accountId, market.makerAccountId, ...owners]);
  const account = requireTradingAccount(
    locked.find((a) => a.id === accountId),
    accountId,
  );
  if (locked.some((row) => owners.includes(row.id) && tradingBarred(row))) {
    throw new EngineError('slippage_exceeded', 'a resting order is no longer available');
  }
  const outcomeIds = board.rows.map((r) => r.id);
  const parties = [...new Set([accountId, ...owners])];
  const heldRows = await tx
    .select()
    .from(positions)
    .where(and(inArray(positions.accountId, parties), inArray(positions.outcomeId, outcomeIds)))
    .orderBy(asc(positions.accountId), asc(positions.outcomeId))
    .for('update');
  const heldBy = (id: string) =>
    heldOf(
      board,
      heldRows.filter((r) => r.accountId === id),
    );

  // The limit before the holdings, as for the other markets (`runTrade`).
  if (rest === null && input.maxCostMicro !== null && walk.costMicro > input.maxCostMicro) {
    throw new EngineError('slippage_exceeded', 'price moved past the limit', {
      costMicro: walk.costMicro.toString(),
      maxCostMicro: input.maxCostMicro.toString(),
    });
  }

  // No naked shorts, and no sale of what another open sale holds: a sale needs its whole size free.
  const side = order.outcome;
  if (order.action === 'sell') {
    requireHeld(freeOf(heldBy(accountId), lockedSharesOf(open, accountId))[side], -order.sizeMicro);
  }

  // What every account's shares change by, and what its open sales still hold afterwards: the pairs it then holds free
  // are closed at 1 each, whoever's order it was (a pair is never left standing, `MONEY.md`).
  const change = new Map<string, Held>();
  const move = (id: string, s: Held) => {
    const now = change.get(id) ?? empty();
    change.set(id, { yes: now.yes + s.yes, no: now.no + s.no });
  };
  if (walk.makerSharesMicro !== 0n) move(accountId, shareOf(side, walk.makerSharesMicro));
  for (const s of steps) {
    move(accountId, s.legs.takerShares);
    move(s.order.accountId, s.legs.restingShares);
  }
  const pairs = new Map<string, bigint>();
  if (crossed) {
    for (const id of parties) {
      const holds = lockedSharesOf(open, id);
      for (const s of steps) {
        if (s.order.accountId === id && s.order.action === 'sell') holds[s.order.outcome] -= s.sizeMicro;
      }
      if (id === accountId && order.action === 'sell') holds[side] += restMicro;
      const now = heldBy(id);
      const d = change.get(id) ?? empty();
      const p = pairsIn(freeOf({ yes: now.yes + d.yes, no: now.no + d.no }, holds));
      if (p > 0n) pairs.set(id, p);
    }
  }
  const takerPairs = pairs.get(accountId) ?? 0n;
  const feeMicro = crossed ? tradeFeeMicro(walk.sharesMicro, walk.costMicro, await getTradeFeeBps(tx)) : 0n;
  // A buy that rests keeps its cash in the maker's account, at its limit price for what is left of it.
  const escrowMicro =
    rest !== null && order.action === 'buy' && restMicro > 0n ? cashAt(order.limitTicks!, restMicro) : 0n;
  requireBalance(account, walk.costMicro + feeMicro + escrowMicro, redeemPays(takerPairs), feeMicro);

  // -- writes ------------------------------------------------------------------------------------------------------
  const ordinalOf = (outcome: Outcome) => board.rows.findIndex((r) => r.label === outcome);
  let fill: Fill | null = null;
  let balanceAfterMicro = account.balanceMicro;
  let afterState = board.state;
  let mineId: string | null = null;
  let positionAfterMicro = 0n;
  const makerId = market.makerAccountId;

  if (crossed) {
    const [mine] = await tx
      .insert(orders)
      .values({
        accountId,
        marketId: market.id,
        outcomeId: board.rows[walk.index].id,
        sharesMicro: walk.sharesMicro,
        costMicro: walk.costMicro,
        feeMicro,
        redeemedMicro: takerPairs,
        priceBefore: walk.priceBefore,
        priceAfter: walk.priceAfter,
        idempotencyKey: input.idempotencyKey,
        via: input.via,
      })
      .returning();
    // A row for each resting order met, in the owner's name: its shares and its cash. The pairs its owner now closes
    // are on the first of its rows.
    const rowOf = new Map<string, string>();
    const counted = new Set<string>();
    // Each resting order's fill, for its owner's trading day (#223).
    const restingFills: { accountId: string; orderId: string; cashMicro: bigint }[] = [];
    for (const s of steps) {
      const o = s.order;
      const buys = o.action === 'buy';
      const sameOutcome = o.outcome === order.outcome;
      const [row] = await tx
        .insert(orders)
        .values({
          accountId: o.accountId,
          marketId: market.id,
          outcomeId: board.rows[ordinalOf(o.outcome)].id,
          sharesMicro: buys ? s.sizeMicro : -s.sizeMicro,
          costMicro: buys ? s.legs.cashMicro : -s.legs.cashMicro,
          feeMicro: 0n,
          redeemedMicro: counted.has(o.accountId) ? 0n : (pairs.get(o.accountId) ?? 0n),
          priceBefore: sameOutcome ? walk.priceBefore : 1 - walk.priceBefore,
          priceAfter: sameOutcome ? walk.priceAfter : 1 - walk.priceAfter,
          restingOrderId: o.id,
        })
        .returning();
      counted.add(o.accountId);
      if (!rowOf.has(o.accountId)) rowOf.set(o.accountId, row.id);
      restingFills.push({ accountId: o.accountId, orderId: row.id, cashMicro: s.legs.cashMicro });
      const left = o.remainingMicro - s.sizeMicro;
      await tx
        .update(restingOrders)
        .set({
          remainingMicro: left,
          escrowMicro: buys ? cashAt(o.limitTicks, left) : 0n,
          status: left === 0n ? 'filled' : 'open',
          closedAt: left === 0n ? sql`clock_timestamp()` : null,
        })
        .where(eq(restingOrders.id, o.id));
      await participate(market.problemId, o.accountId, takenPartAt.order(row.id), tx);
    }

    // The share counts: the maker's part, the pairs made and handed back, less the pairs closed below.
    const counts = [0n, 0n];
    counts[walk.index] += walk.makerSharesMicro;
    for (const s of steps) {
      counts[0] += s.legs.countsMicro;
      counts[1] += s.legs.countsMicro;
    }
    const closedPairs = [...pairs.values()].reduce((a, b) => a + b, 0n);
    for (let i = 0; i < 2; i += 1) {
      const delta = counts[i] - closedPairs;
      if (delta !== 0n) {
        await tx
          .update(outcomes)
          .set({ sharesMicro: sql`${outcomes.sharesMicro} + ${delta}` })
          .where(eq(outcomes.id, board.rows[i].id));
      }
    }
    afterState =
      walk.makerSharesMicro !== 0n ? board.maker.apply(board.state, walk.index, walk.makerSharesMicro) : board.state;
    const tradedMicro = walk.costMicro < 0n ? -walk.costMicro : walk.costMicro;
    await tx
      .update(markets)
      .set({
        volumeMicro: sql`${markets.volumeMicro} + ${tradedMicro}`,
        feePotMicro: sql`${markets.feePotMicro} + ${feeMicro}`,
        orderCount: sql`${markets.orderCount} + 1`,
        lastTradeAt: mine.createdAt,
      })
      .where(eq(markets.id, market.id));
    mineId = mine.id;
    await participate(market.problemId, accountId, takenPartAt.order(mine.id), tx);

    // Money: each account's net for the order in one pair of rows with the maker's, as the legs say (they add up to zero).
    balanceAfterMicro = await credit(tx, accountId, -walk.costMicro, 'trade', {
      orderId: mine.id,
      marketId: market.id,
    });
    const makerNet = steps.reduce((sum, s) => sum + s.legs.makerBalanceMicro, walk.makerCostMicro);
    await credit(tx, makerId, makerNet, 'trade', { orderId: mine.id, marketId: market.id });
    const paid = new Map<string, bigint>();
    for (const s of steps)
      paid.set(s.order.accountId, (paid.get(s.order.accountId) ?? 0n) + s.legs.restingBalanceMicro);
    for (const [id, micro] of [...paid].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      await credit(tx, id, micro, 'trade', { orderId: rowOf.get(id)!, marketId: market.id });
    }
    if (feeMicro > 0n) {
      // The fee goes from the trader to the maker's account, into the market's pot, counted apart from the pool.
      balanceAfterMicro = await credit(tx, accountId, -feeMicro, 'fee', { orderId: mine.id, marketId: market.id });
      await credit(tx, makerId, feeMicro, 'fee', { orderId: mine.id, marketId: market.id });
    }

    // Positions, in account order: the fills' shares, then the pairs closed.
    for (const id of parties) {
      const d = change.get(id) ?? empty();
      for (const i of [0, 1]) {
        const delta = i === 0 ? d.yes : d.no;
        if (delta === 0n) continue;
        await tx
          .insert(positions)
          .values({ accountId: id, outcomeId: board.rows[i].id, sharesMicro: delta })
          .onConflictDoUpdate({
            target: [positions.accountId, positions.outcomeId],
            set: { sharesMicro: sql`${positions.sharesMicro} + ${delta}` },
          });
      }
    }
    for (const [id, p] of [...pairs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      await tx
        .update(positions)
        .set({ sharesMicro: sql`${positions.sharesMicro} - ${p}` })
        .where(and(eq(positions.accountId, id), inArray(positions.outcomeId, outcomeIds)));
      const orderId = id === accountId ? mine.id : rowOf.get(id)!;
      const after = await credit(tx, id, redeemPays(p), 'redeem', { orderId, marketId: market.id });
      await credit(tx, makerId, -redeemPays(p), 'redeem', { orderId, marketId: market.id });
      if (id === accountId) balanceAfterMicro = after;
    }
    // The first qualifying fill of the UTC day pays the daily trading bonus (#223), to the order's account and to the
    // owners of the resting orders it filled alike, in this transaction: their rows are locked above.
    const lockedRow = (id: string) => locked.find((a) => a.id === id)!;
    const bonus = await recordTradingDays(tx, [
      { account, orderId: mine.id, cashMicro: walk.costMicro, at: mine.createdAt },
      ...restingFills.map((f) => ({
        account: lockedRow(f.accountId),
        orderId: f.orderId,
        cashMicro: f.cashMicro,
        at: mine.createdAt,
      })),
    ]);
    balanceAfterMicro += bonus.get(accountId) ?? 0n;
    const dailyBonus = await bonusOfFill(tx, accountId, bonus, mine.createdAt);
    const [position] = await tx
      .select({ sharesMicro: positions.sharesMicro })
      .from(positions)
      .where(and(eq(positions.accountId, accountId), eq(positions.outcomeId, board.rows[walk.index].id)));
    positionAfterMicro = position?.sharesMicro ?? 0n;
    fill = {
      marketId: market.id,
      outcomeId: board.rows[walk.index].id,
      outcomeLabel: board.rows[walk.index].label,
      sharesMicro: walk.sharesMicro,
      costMicro: walk.costMicro,
      feeMicro,
      priceBefore: walk.priceBefore,
      priceAfter: walk.priceAfter,
      redeemedPairsMicro: takerPairs,
      redeemPayoutMicro: redeemPays(takerPairs),
      orderId: mine.id,
      accountId,
      balanceAfterMicro,
      positionAfterMicro,
      createdAt: mine.createdAt,
      replayed: false,
      dailyBonus,
    };
  }

  let rested: RestingRow | null = null;
  if (rest !== null) {
    const status = restMicro > 0n ? 'open' : droppedMicro > 0n ? 'cancelled' : 'filled';
    [rested] = await tx
      .insert(restingOrders)
      .values({
        marketId: market.id,
        accountId,
        outcome: order.outcome,
        side: order.action,
        limitTicks: order.limitTicks!,
        sizeMicro: order.sizeMicro,
        remainingMicro: restMicro + droppedMicro,
        escrowMicro,
        status,
        closedFor: droppedMicro > 0n ? 'user' : null,
        closedAt: status === 'open' ? null : sql`clock_timestamp()`,
        idempotencyKey: rest.idempotencyKey,
        via: input.via,
      })
      .returning();
    if (escrowMicro > 0n) {
      const left = await credit(tx, accountId, -escrowMicro, 'escrow', { marketId: market.id });
      await credit(tx, makerId, escrowMicro, 'escrow', { marketId: market.id });
      if (fill) fill = { ...fill, balanceAfterMicro: left };
    }
  }
  // The reversible fade of the book (#219, 7.1, `book-fade.ts`), once the real depth is what it is now: the rule runs on it
  // under this market's lock, and the maker's stored state is written if the rule moved a level or an order moved a layer.
  {
    const faded = await runFade(tx, market, afterState, market.orderCount + (crossed ? 1 : 0));
    const nextParams = faded ?? afterState.params ?? null;
    if (nextParams !== (market.makerParams ?? null)) {
      await tx.update(markets).set({ makerParams: nextParams }).where(eq(markets.id, market.id));
    }
    afterState = { ...afterState, params: nextParams };
  }
  // The reference price the pages read (`reference.ts`), once the depth is what it is now: after a fill, stored with its
  // row and on the market; after a rest that crossed nothing, on the market alone.
  if (mineId !== null) {
    const reference = await referenceAfter(
      tx,
      market,
      afterState,
      tradeYes(walk.index, walk.costMicro, walk.sharesMicro),
    );
    await tx.update(orders).set(orderColumns(reference)).where(eq(orders.id, mineId));
    await tx.update(markets).set(marketColumns(reference)).where(eq(markets.id, market.id));
  } else if (rested !== null) {
    await storeCurrentReference(tx, market.id);
  }
  return { fill, rested };
}

/** The reference price of the market as the book is now, on the market, for a change that is not a fill. */
const storeCurrentReference = storeReference;

// The reference price reads the real depth of a book market from here: one line, where the book is defined.
setDepthSource(async (ex, id) => realLevelsOfBook(await depthByLevel(ex, id)));
// So does the fade of the book: the real resting size at each whole percent, the others' orders (a sum, no account on it).
depthSource.read = async (ex, id) => {
  const view = await depthByLevel(ex, id);
  const sizes = (levels: BookLevelView[]) =>
    new Map(levels.filter((l) => l.othersMicro > 0n).map((l) => [l.level, l.othersMicro] as const));
  return { ask: sizes(view.asks), bid: sizes(view.bids) };
};

/** `size` micro-shares of `outcome`, signed, as a change of what an account holds. */
function shareOf(outcome: Outcome, size: bigint): Held {
  return outcome === 'yes' ? { yes: size, no: 0n } : { yes: 0n, no: size };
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
    if (row.side === 'sell') await closeFreePairs(tx, market, accountId, orderId);
    // The fade runs on the book without this order, then the reference price is read from what is left.
    await fadeMarket(market.id, {}, tx);
    await storeCurrentReference(tx, market.id);
    return presentLimitOrder(closed);
  });
}

/**
 * Closes the YES and NO pairs an account holds free in a market once a cancelled sale has freed its shares (#219
 * review, `MONEY.md` clause 8: no account holds both after an order): 1 for each pair, from the maker's pool, as an
 * order's redeem does. The redeem is on a row of `orders` of its own with no shares and no cost, linked to the cancelled
 * order (`resting_order_id`), so the tape leaves it out and `redeemed_micro` still matches the `redeem` rows. In the
 * caller's transaction, under the market's lock and the account's.
 */
async function closeFreePairs(tx: Executor, market: Market, accountId: string, cancelledId: string): Promise<void> {
  const board = await readBoard(tx, market);
  const outcomeIds = board.rows.map((r) => r.id);
  const held = heldOf(
    board,
    await tx
      .select()
      .from(positions)
      .where(and(eq(positions.accountId, accountId), inArray(positions.outcomeId, outcomeIds)))
      .orderBy(asc(positions.outcomeId))
      .for('update'),
  );
  const still = await tx
    .select()
    .from(restingOrders)
    .where(
      and(
        eq(restingOrders.marketId, market.id),
        eq(restingOrders.accountId, accountId),
        eq(restingOrders.status, 'open'),
      ),
    );
  const pairs = pairsIn(freeOf(held, lockedSharesOf(still, accountId)));
  if (pairs <= 0n) return;
  const yes = board.maker.yesPrice(board.state);
  const [row] = await tx
    .insert(orders)
    .values({
      accountId,
      marketId: market.id,
      outcomeId: board.rows[0].id,
      sharesMicro: 0n,
      costMicro: 0n,
      feeMicro: 0n,
      redeemedMicro: pairs,
      priceBefore: yes,
      priceAfter: yes,
      restingOrderId: cancelledId,
    })
    .returning();
  await tx
    .update(positions)
    .set({ sharesMicro: sql`${positions.sharesMicro} - ${pairs}` })
    .where(and(eq(positions.accountId, accountId), inArray(positions.outcomeId, outcomeIds)));
  await tx
    .update(outcomes)
    .set({ sharesMicro: sql`${outcomes.sharesMicro} - ${pairs}` })
    .where(inArray(outcomes.id, outcomeIds));
  await credit(tx, accountId, redeemPays(pairs), 'redeem', { orderId: row.id, marketId: market.id });
  await credit(tx, market.makerAccountId, -redeemPays(pairs), 'redeem', { orderId: row.id, marketId: market.id });
}

/** One of the account's own limit orders, in any state; someone else's is `not_found`, as if it did not exist. */
export async function getLimitOrder(
  accountId: string,
  orderId: string,
  database: Db = getDb(),
): Promise<LimitOrderView> {
  const [row] = await database
    .select()
    .from(restingOrders)
    .where(and(eq(restingOrders.id, orderId), eq(restingOrders.accountId, accountId)));
  if (!row) throw new EngineError('not_found', `no limit order ${orderId}`);
  return presentLimitOrder(row);
}

/**
 * Cancels every open limit order of the account's, in one market or in all of them (issue #219). One transaction for
 * each market, in the lock order of every write to a book: the market, then the owner and the maker's account, then
 * the orders; each buy gets its escrow back in one pair of ledger rows. A market that fails does not undo the ones
 * already done: those stay cancelled. Returns the cancelled ids.
 */
export async function cancelAllLimitOrders(
  accountId: string,
  marketId: string | null,
  database: Db = getDb(),
): Promise<string[]> {
  const found = await database
    .selectDistinct({ marketId: restingOrders.marketId })
    .from(restingOrders)
    .where(
      and(
        eq(restingOrders.accountId, accountId),
        eq(restingOrders.status, 'open'),
        marketId ? eq(restingOrders.marketId, marketId) : undefined,
      ),
    );
  const cancelled: string[] = [];
  // Markets in id order, so two of these never wait on each other.
  for (const { marketId: id } of found.toSorted((a, b) => (a.marketId < b.marketId ? -1 : 1))) {
    cancelled.push(
      ...(await database.transaction(async (tx) => {
        const market = await lockMarket(tx, id);
        await lockAccounts(tx, [accountId, market.makerAccountId]);
        const open = await tx
          .select()
          .from(restingOrders)
          .where(
            and(
              eq(restingOrders.marketId, id),
              eq(restingOrders.accountId, accountId),
              eq(restingOrders.status, 'open'),
            ),
          )
          .orderBy(asc(restingOrders.createdAt), asc(restingOrders.id))
          .for('update');
        if (open.length === 0) return [];
        const owed = open.reduce((sum, row) => sum + row.escrowMicro, 0n);
        if (owed > 0n) {
          await credit(tx, market.makerAccountId, -owed, 'escrow', { marketId: market.id });
          await credit(tx, accountId, owed, 'escrow', { marketId: market.id });
        }
        await tx
          .update(restingOrders)
          .set({ status: 'cancelled', closedFor: 'user', closedAt: new Date(), escrowMicro: 0n })
          .where(
            inArray(
              restingOrders.id,
              open.map((row) => row.id),
            ),
          );
        const sale = open.find((row) => row.side === 'sell');
        if (sale) await closeFreePairs(tx, market, accountId, sale.id);
        await fadeMarket(market.id, {}, tx);
        await storeCurrentReference(tx, market.id);
        return open.map((row) => row.id);
      })),
    );
  }
  return cancelled;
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
