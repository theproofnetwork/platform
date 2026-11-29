import { randomBytes } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation, pgConstraint } from '@/db/errors';
import * as schema from '@/db/schema';
import { accounts, challenges, marketAdminEvents, markets, orders, outcomes, positions } from '@/db/schema';
import { cost, costToTrade, prices } from '@/lib/lmsr';
import { costToMicro, microToFloat, unitsToMicro } from '@/lib/money';
import { EngineError } from './errors';
import * as events from './events';
import { participate, takenPartAt } from './participants';
import { credit, type Db, type Executor } from './ledger';
import { problemForChallenge } from './problems';

/**
 * The engine. **The only module that writes market state** (`markets`,
 * `outcomes`, `orders`, `positions`, and the ledger rows they cause). Ported
 * from acceptodds via qedmarket; what differs is where the money comes from
 * and how a market ends.
 *
 * ## How the money moves, and why it is conserved
 *
 * Every market has its own **maker account** (`markets.maker_account_id`), and
 * the maker's balance is always `C(q)`, the cost function's current value:
 *
 *   - at creation the creator pays the fixed collateral `C(0) = b·ln 2` into
 *     the maker (specs/platform.md);
 *   - every trade moves its cost between the trader and the maker;
 *   - at resolution the maker pays 1 credit per winning share, which is at
 *     most `C(q)`, and what is left goes back to the creator;
 *   - when an admin voids a market (`voidMarket`), the maker refunds what each
 *     account put in net and gives the rest back to the creator.
 *
 * `b` is fixed at creation and never changes. Every movement is a balanced
 * pair of ledger rows, so the sum of all balances is exactly what was granted
 * and never moves, and the maker never goes negative.
 *
 * ## Lock order
 *
 * Market rows before account rows, always. Two transactions that took them the
 * other way round would deadlock. A pause or resume also takes the lock of the
 * market's (challenge, verifier) pair (`lockPair`) after the market's, which is
 * what starting a submission's run takes (`submissions.ts`).
 */

export const OUTCOMES = ['yes', 'no'] as const;
export type Verdict = (typeof OUTCOMES)[number];

export interface Quote {
  marketId: string;
  outcomeId: string;
  outcomeLabel: string;
  /** Signed: negative is a sell. */
  sharesMicro: bigint;
  /** Priced for the whole size, slippage included; not `shares × price`. Positive is paid, negative received. */
  costMicro: bigint;
  priceBefore: number;
  priceAfter: number;
}

export interface Fill extends Quote {
  orderId: string;
  accountId: string;
  balanceAfterMicro: bigint;
  positionAfterMicro: bigint;
  createdAt: Date;
  /** True when an `idempotencyKey` replay returned the original fill. */
  replayed: boolean;
}

export type OrderVia = 'web' | 'api' | null;

// ---------------------------------------------------------------------------
// the share vector
// ---------------------------------------------------------------------------

interface Board {
  /** Share quantities as floats, indexed by `ordinal`. */
  q: number[];
  /** Outcome rows in `ordinal` order. */
  rows: schema.Outcome[];
  b: number;
}

async function readBoard(ex: Executor, market: schema.Market): Promise<Board> {
  const rows = await ex.select().from(outcomes).where(eq(outcomes.marketId, market.id)).orderBy(asc(outcomes.ordinal));
  if (rows.length !== OUTCOMES.length) {
    throw new EngineError('invalid_market', `market ${market.id} has ${rows.length} outcomes`);
  }
  // The cost function is indexed by ordinal: a gap would reprice the wrong outcome.
  rows.forEach((row, i) => {
    if (row.ordinal !== i) throw new EngineError('invalid_market', `market ${market.id} has a gap in its ordinals`);
  });
  return { rows, b: market.b, q: rows.map((r) => microToFloat(r.sharesMicro)) };
}

/** The YES price, for sorting. */
function headline(q: number[], b: number): number {
  return prices(q, b)[0];
}

async function lockMarket(tx: Executor, marketId: string): Promise<schema.Market> {
  const [market] = await tx.select().from(markets).where(eq(markets.id, marketId)).for('update');
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  return market;
}

/**
 * The account that pays, locked. A banned one is refused here, under the lock (issue #80): a ban takes the
 * same lock, so an order or market already past the API's check can't slip in after the ban commits.
 */
async function lockAccount(tx: Executor, accountId: string): Promise<schema.Account> {
  const [account] = await tx.select().from(accounts).where(eq(accounts.id, accountId)).for('update');
  if (!account) throw new EngineError('not_found', `no account ${accountId}`);
  if (account.bannedAt) throw new EngineError('account_banned', 'this account is banned: it can read, but not write');
  return account;
}

function requireBalance(account: schema.Account, costMicro: bigint): void {
  if (account.balanceMicro < costMicro) {
    throw new EngineError('insufficient_balance', 'not enough money', {
      costMicro: costMicro.toString(),
      balanceMicro: account.balanceMicro.toString(),
    });
  }
}

// ---------------------------------------------------------------------------
// creating a market
// ---------------------------------------------------------------------------

/**
 * The collateral every market's creator pays: the market maker's maximum
 * loss, `b · ln 2` (specs/platform.md). The same fixed amount for every
 * market for now, so `b` is the same too.
 */
export function marketCollateralMicro(): bigint {
  const raw = process.env.MARKET_COLLATERAL_MICRO?.trim();
  return raw ? BigInt(raw) : unitsToMicro(100);
}

export interface CreateMarketInput {
  /** The problem it goes under; by default its challenge's (`problemForChallenge`). */
  problemId?: string;
  challengeId: string;
  /** If given, it must be the challenge's. */
  verifierId?: string;
  dueAt: Date;
  creatorId: string;
  /** Defaults to the challenge's slug and the due date. */
  slug?: string;
  now?: Date;
}

/**
 * Open a market on (challenge, verifier, due date), funded by its creator's
 * collateral. `b` follows from the collateral and never changes.
 */
export async function createMarket(input: CreateMarketInput, database: Db = getDb()) {
  const now = input.now ?? new Date();
  if (!(input.dueAt.getTime() > now.getTime())) {
    throw new EngineError('invalid_due_date', 'the due date must be in the future');
  }

  // C(0, b) = b·ln 2: the collateral fixes b. Rounded once, in the house's favour.
  const b = microToFloat(marketCollateralMicro()) / Math.LN2;
  const opening = [0, 0];
  const collateralMicro = costToMicro(cost(opening, b));

  const [challenge] = await database.select().from(challenges).where(eq(challenges.id, input.challengeId));
  if (!challenge) throw new EngineError('not_found', `no challenge ${input.challengeId}`);
  if (input.verifierId && input.verifierId !== challenge.verifierId) {
    throw new EngineError('invalid_market', 'the challenge is for another verifier');
  }

  const problemId = input.problemId ?? (await problemForChallenge(challenge, input.creatorId, database)).id;

  const wanted = input.slug ?? `${challenge.slug}-${input.dueAt.toISOString().slice(0, 10)}`.slice(0, 60);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const slug = attempt === 0 ? wanted : `${wanted.slice(0, 53)}-${randomBytes(3).toString('hex')}`;
    try {
      const created = await insertMarket(database, {
        ...input,
        problemId,
        verifierId: challenge.verifierId,
        slug,
        b,
        collateralMicro,
      });
      events.log('market.created', { accountId: input.creatorId, marketId: created.marketId });
      return created;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      if (pgConstraint(err) === 'markets_challenge_verifier_due_key') {
        throw new EngineError('market_exists', 'a market on this challenge, verifier and due date already exists');
      }
      if (input.slug) throw new EngineError('slug_taken', `the slug "${input.slug}" is taken`);
    }
  }
  throw new EngineError('slug_taken', 'could not find a free slug');
}

async function insertMarket(
  database: Db,
  input: CreateMarketInput & {
    problemId: string;
    verifierId: string;
    slug: string;
    b: number;
    collateralMicro: bigint;
  },
) {
  return database.transaction(async (tx) => {
    const creator = await lockAccount(tx, input.creatorId);
    requireBalance(creator, input.collateralMicro);

    const [maker] = await tx
      .insert(accounts)
      .values({ handle: `market:${input.slug}`, displayName: `Maker of ${input.slug}`, isHouse: true })
      .returning();

    const opening = [0, 0];
    const [market] = await tx
      .insert(markets)
      .values({
        slug: input.slug,
        problemId: input.problemId,
        kind: 'solved_by',
        challengeId: input.challengeId,
        verifierId: input.verifierId,
        dueAt: input.dueAt,
        b: input.b,
        collateralMicro: input.collateralMicro,
        makerAccountId: maker.id,
        createdBy: creator.id,
        headline: headline(opening, input.b),
      })
      .returning();

    const outcomeRows = await tx
      .insert(outcomes)
      .values(OUTCOMES.map((label, ordinal) => ({ marketId: market.id, label, ordinal, sharesMicro: 0n })))
      .returning();

    await credit(tx, creator.id, -input.collateralMicro, 'collateral', { marketId: market.id });
    await credit(tx, maker.id, input.collateralMicro, 'collateral', { marketId: market.id });

    return {
      marketId: market.id,
      problemId: market.problemId,
      slug: market.slug,
      outcomeIds: outcomeRows.sort((x, y) => x.ordinal - y.ordinal).map((r) => r.id),
      b: input.b,
      collateralMicro: input.collateralMicro,
    };
  });
}

// ---------------------------------------------------------------------------
// quote and trade
// ---------------------------------------------------------------------------

const MAX_TRADE_MICRO = BigInt(Number.MAX_SAFE_INTEGER);

function priceTrade(board: Board, index: number, sharesMicro: bigint, marketId: string): Quote {
  if (sharesMicro === 0n) throw new EngineError('invalid_size', 'a trade of zero shares is not a trade');
  // The LMSR runs on numbers: a size past 2^53 can't be priced exactly (issue #48).
  if (sharesMicro > MAX_TRADE_MICRO || sharesMicro < -MAX_TRADE_MICRO) {
    throw new EngineError('invalid_size', `a trade is at most ${MAX_TRADE_MICRO} micro-shares`);
  }
  const delta = microToFloat(sharesMicro);
  const after = board.q.slice();
  after[index] += delta;
  // Rounded exactly once, here, on the way to the database.
  const costMicro = costToMicro(costToTrade(board.q, index, delta, board.b));
  // Dust: shares for nothing, or sold for nothing, only clutter the tape (issue #48).
  if (costMicro === 0n) {
    throw new EngineError('invalid_size', 'too small a trade: it would cost 0 \\$', {
      sharesMicro: sharesMicro.toString(),
    });
  }
  return {
    marketId,
    outcomeId: board.rows[index].id,
    outcomeLabel: board.rows[index].label,
    sharesMicro,
    costMicro,
    priceBefore: prices(board.q, board.b)[index],
    priceAfter: prices(after, board.b)[index],
  };
}

function outcomeIndex(board: Board, outcomeId: string, marketId: string): number {
  const index = board.rows.findIndex((r) => r.id === outcomeId);
  if (index < 0) throw new EngineError('not_found', `outcome ${outcomeId} is not on market ${marketId}`);
  return index;
}

/**
 * Price a hypothetical trade. **Never writes.** Advisory: `trade()` re-prices
 * under the lock and checks the caller's `maxCostMicro`.
 */
export async function quote(
  marketId: string,
  outcomeId: string,
  sharesMicro: bigint,
  database: Db = getDb(),
  /** Who asks, when known: a sell they couldn't place is refused as the order would be. */
  accountId: string | null = null,
) {
  const [market] = await database.select().from(markets).where(eq(markets.id, marketId));
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  requireTradable(market, new Date());
  const board = await readBoard(database, market);
  const index = outcomeIndex(board, outcomeId, marketId);
  const priced = priceTrade(board, index, sharesMicro, marketId);
  if (accountId && sharesMicro < 0n) {
    const [held] = await database
      .select({ sharesMicro: positions.sharesMicro })
      .from(positions)
      .where(and(eq(positions.accountId, accountId), eq(positions.outcomeId, outcomeId)));
    requireHeld(held?.sharesMicro ?? 0n, sharesMicro);
  }
  return priced;
}

/** No naked shorts: an unbacked short takes proceeds now and owes later. */
function requireHeld(heldMicro: bigint, sharesMicro: bigint): void {
  if (sharesMicro < 0n && heldMicro + sharesMicro < 0n) {
    throw new EngineError('insufficient_shares', 'cannot sell more shares than are held', {
      heldMicro: heldMicro.toString(),
      sellingMicro: (-sharesMicro).toString(),
    });
  }
}

/** A key names one order: another order with it is a mistake, not a retry. */
function sameOrder(fill: Fill, marketId: string, outcomeId: string, sharesMicro: bigint): Fill {
  if (fill.marketId === marketId && fill.outcomeId === outcomeId && fill.sharesMicro === sharesMicro) return fill;
  throw new EngineError('idempotency_conflict', 'this key was used for another order');
}

/** Trading stops at the due date, and while an admin has paused it; the market resolves once its submissions are verified. */
function requireTradable(market: typeof markets.$inferSelect, now: Date): void {
  if (market.status !== 'open') throw new EngineError('market_not_open', `market ${market.id} is ${market.status}`);
  if (market.pausedAt) {
    throw new EngineError('market_paused', `market ${market.id} is paused by an admin: ${market.pauseReason}`, {
      reason: market.pauseReason,
    });
  }
  if (now.getTime() >= market.dueAt.getTime()) {
    throw new EngineError('market_closed', `market ${market.id} closed for trading at its due date`);
  }
}

/**
 * Buy or sell. **Selling is a trade with negative `sharesMicro`**; there is no
 * separate path. `maxCostMicro` is the slippage limit in the same signed
 * convention as `Quote.costMicro`.
 */
export async function trade(
  accountId: string,
  marketId: string,
  outcomeId: string,
  sharesMicro: bigint,
  maxCostMicro: bigint,
  idempotencyKey: string | null = null,
  database: Db = getDb(),
  via: OrderVia = null,
): Promise<Fill> {
  try {
    const fill = await runTrade(
      accountId,
      marketId,
      outcomeId,
      sharesMicro,
      maxCostMicro,
      idempotencyKey,
      database,
      via,
    );
    if (!fill.replayed) events.log('order.placed', { accountId, marketId });
    return fill;
  } catch (err) {
    // Two retries raced past the in-transaction check: the loser returns the winner's fill.
    if (idempotencyKey && isUniqueViolation(err)) {
      const replay = await findFillByIdempotencyKey(database, accountId, idempotencyKey);
      if (replay) return sameOrder(replay, marketId, outcomeId, sharesMicro);
    }
    throw err;
  }
}

async function runTrade(
  accountId: string,
  marketId: string,
  outcomeId: string,
  sharesMicro: bigint,
  maxCostMicro: bigint,
  idempotencyKey: string | null,
  database: Db,
  via: OrderVia,
): Promise<Fill> {
  if (sharesMicro === 0n) throw new EngineError('invalid_size', 'a trade of zero shares is not a trade');

  return database.transaction(async (tx) => {
    // The lock that makes concurrent trades correct: it serializes this market only.
    const market = await lockMarket(tx, marketId);

    if (idempotencyKey) {
      const replay = await findFillByIdempotencyKey(tx, accountId, idempotencyKey);
      if (replay) return sameOrder(replay, marketId, outcomeId, sharesMicro);
    }
    requireTradable(market, new Date());

    const account = await lockAccount(tx, accountId);
    const board = await readBoard(tx, market);
    const index = outcomeIndex(board, outcomeId, marketId);
    const priced = priceTrade(board, index, sharesMicro, marketId);

    if (priced.costMicro > maxCostMicro) {
      throw new EngineError('slippage_exceeded', 'price moved past the limit', {
        costMicro: priced.costMicro.toString(),
        maxCostMicro: maxCostMicro.toString(),
      });
    }
    requireBalance(account, priced.costMicro);

    const [held] = await tx
      .select()
      .from(positions)
      .where(and(eq(positions.accountId, accountId), eq(positions.outcomeId, outcomeId)))
      .for('update');
    // No naked shorts: that is how a balance goes negative and a maker becomes unable to pay.
    requireHeld(held?.sharesMicro ?? 0n, sharesMicro);

    await tx
      .update(outcomes)
      .set({ sharesMicro: sql`${outcomes.sharesMicro} + ${sharesMicro}` })
      .where(eq(outcomes.id, outcomeId));

    const [order] = await tx
      .insert(orders)
      .values({
        accountId,
        marketId,
        outcomeId,
        sharesMicro,
        costMicro: priced.costMicro,
        priceBefore: priced.priceBefore,
        priceAfter: priced.priceAfter,
        idempotencyKey,
        via,
      })
      .returning();

    const after = board.q.slice();
    after[index] += microToFloat(sharesMicro);
    const tradedMicro = priced.costMicro < 0n ? -priced.costMicro : priced.costMicro;
    await tx
      .update(markets)
      .set({
        volumeMicro: sql`${markets.volumeMicro} + ${tradedMicro}`,
        orderCount: sql`${markets.orderCount} + 1`,
        lastTradeAt: order.createdAt,
        headline: headline(after, board.b),
      })
      .where(eq(markets.id, marketId));
    await participate(market.problemId, accountId, takenPartAt.order(order.id), tx);

    const balanceAfterMicro = await credit(tx, accountId, -priced.costMicro, 'trade', { orderId: order.id, marketId });
    await credit(tx, market.makerAccountId, priced.costMicro, 'trade', { orderId: order.id, marketId });

    const [position] = await tx
      .insert(positions)
      .values({ accountId, outcomeId, sharesMicro })
      .onConflictDoUpdate({
        target: [positions.accountId, positions.outcomeId],
        set: { sharesMicro: sql`${positions.sharesMicro} + ${sharesMicro}` },
      })
      .returning();

    return {
      ...priced,
      orderId: order.id,
      accountId,
      balanceAfterMicro,
      positionAfterMicro: position.sharesMicro,
      createdAt: order.createdAt,
      replayed: false,
    };
  });
}

export async function findFillByIdempotencyKey(
  ex: Executor,
  accountId: string,
  idempotencyKey: string,
): Promise<Fill | null> {
  const [existing] = await ex
    .select({ order: orders, label: outcomes.label })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .where(and(eq(orders.accountId, accountId), eq(orders.idempotencyKey, idempotencyKey)));
  if (!existing) return null;
  const { order } = existing;
  const [account] = await ex.select().from(accounts).where(eq(accounts.id, accountId));
  const [position] = await ex
    .select()
    .from(positions)
    .where(and(eq(positions.accountId, accountId), eq(positions.outcomeId, order.outcomeId)));
  return {
    marketId: order.marketId,
    outcomeId: order.outcomeId,
    outcomeLabel: existing.label,
    sharesMicro: order.sharesMicro,
    costMicro: order.costMicro,
    priceBefore: order.priceBefore,
    priceAfter: order.priceAfter,
    orderId: order.id,
    accountId,
    balanceAfterMicro: account?.balanceMicro ?? 0n,
    positionAfterMicro: position?.sharesMicro ?? 0n,
    createdAt: order.createdAt,
    replayed: true,
  };
}

// ---------------------------------------------------------------------------
// resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a market: pay 1 credit per winning share from the maker, zero every
 * position, return what the maker has left to the market's creator, and mark
 * the market resolved. `submissionId` is the passing submission on YES.
 *
 * **Idempotent**: a second call on a resolved market changes nothing and
 * returns `false`. So does a call on a voided market, or on a paused one: it
 * resolves once it is resumed (issue #16). Deciding *whether* a market
 * resolves is `verification/outcome.ts`'s job; this only moves the money.
 */
export async function resolve(
  marketId: string,
  verdict: Verdict,
  submissionId: string | null,
  database: Db = getDb(),
): Promise<boolean> {
  const resolved = await database.transaction(async (tx) => {
    const market = await lockMarket(tx, marketId);
    // Checked under the lock: a pause or void that committed first wins.
    if (market.status !== 'open' || market.pausedAt) return false;

    const board = await readBoard(tx, market);
    const winner = board.rows.find((r) => r.label === verdict);
    if (!winner) throw new EngineError('invalid_market', `market ${marketId} has no outcome ${verdict}`);
    const outcomeIds = board.rows.map((r) => r.id);

    const held = await tx
      .select()
      .from(positions)
      .where(inArray(positions.outcomeId, outcomeIds))
      .orderBy(asc(positions.accountId), asc(positions.outcomeId))
      .for('update');
    for (const position of held) {
      if (position.outcomeId === winner.id && position.sharesMicro > 0n) {
        await credit(tx, position.accountId, position.sharesMicro, 'settlement', { marketId });
        await credit(tx, market.makerAccountId, -position.sharesMicro, 'settlement', { marketId });
      }
    }
    await tx.update(positions).set({ sharesMicro: 0n }).where(inArray(positions.outcomeId, outcomeIds));

    // What the market maker has left goes back to the creator (specs/platform.md).
    const [maker] = await tx.select().from(accounts).where(eq(accounts.id, market.makerAccountId));
    if (maker.balanceMicro > 0n) {
      await credit(tx, market.makerAccountId, -maker.balanceMicro, 'settlement', { marketId });
      await credit(tx, market.createdBy, maker.balanceMicro, 'settlement', { marketId });
    }

    await tx
      .update(markets)
      .set({
        status: 'resolved',
        resolvedOutcomeId: winner.id,
        resolvedSubmissionId: verdict === 'yes' ? submissionId : null,
        resolvedAt: new Date(),
        headline: verdict === 'yes' ? 1 : 0,
      })
      .where(eq(markets.id, marketId));
    return true;
  });

  if (resolved) events.log('market.resolved', { marketId });
  return resolved;
}

/** `C(q)` for a market, in micro-units. While it is open, the maker's balance equals it. */
export async function makerValueMicro(marketId: string, database: Db = getDb()): Promise<bigint> {
  const [market] = await database.select().from(markets).where(eq(markets.id, marketId));
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  const board = await readBoard(database, market);
  return costToMicro(cost(board.q, board.b));
}

// ---------------------------------------------------------------------------
// pause, resume and void (issue #16)
// ---------------------------------------------------------------------------

export type MarketAction = (typeof marketAdminEvents.action.enumValues)[number];

/**
 * The lock of a (challenge, verifier) pair, for the transaction. A pause or
 * resume takes it after the market's row, and a submission takes it before
 * it decides whether its run starts or is held (`submissions.ts`), so a
 * submission can't start its run on a market that a pause has just stopped.
 */
export async function lockPair(tx: Executor, pair: { challengeId: string; verifierId: string }): Promise<void> {
  const key = `pair:${pair.challengeId}:${pair.verifierId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Only a market that hasn't ended can be paused, resumed or voided. */
function requireNotEnded(market: schema.Market): void {
  if (market.status === 'resolved') {
    throw new EngineError('market_already_resolved', `market ${market.id} is already resolved`);
  }
  if (market.status !== 'open') throw new EngineError('market_not_open', `market ${market.id} is ${market.status}`);
}

async function record(
  tx: Executor,
  marketId: string,
  action: MarketAction,
  actorId: string,
  reason: string,
): Promise<void> {
  await tx.insert(marketAdminEvents).values({ marketId, action, actorId, reason });
}

/**
 * Pause a market (an admin's action, issue #16): from now on it takes no
 * quotes or orders (`market_paused`), its new submissions are stored but
 * their runs are held, and it doesn't resolve, by a verdict or by its due
 * date, until it is resumed. The due date doesn't move. Works before and
 * after the due date. Under the market's lock, so a trade either filled
 * before it or is refused.
 */
export async function pauseMarket(
  marketId: string,
  actorId: string,
  reason: string,
  database: Db = getDb(),
): Promise<schema.Market> {
  const paused = await database.transaction(async (tx) => {
    const market = await lockMarket(tx, marketId);
    requireNotEnded(market);
    if (market.pausedAt) throw new EngineError('market_paused', `market ${marketId} is already paused`);
    await lockPair(tx, market);
    const [row] = await tx
      .update(markets)
      .set({ pausedAt: new Date(), pausedBy: actorId, pauseReason: reason })
      .where(eq(markets.id, marketId))
      .returning();
    await record(tx, marketId, 'paused', actorId, reason);
    return row;
  });
  events.log('market.paused', { accountId: actorId, marketId });
  return paused;
}

/**
 * Resume a paused market: trading goes on (until the due date), and its held
 * submissions and its settling can go on, which the caller starts
 * (`market-admin.ts`).
 */
export async function resumeMarket(
  marketId: string,
  actorId: string,
  reason: string,
  database: Db = getDb(),
): Promise<schema.Market> {
  const resumed = await database.transaction(async (tx) => {
    const market = await lockMarket(tx, marketId);
    requireNotEnded(market);
    if (!market.pausedAt) throw new EngineError('market_not_paused', `market ${marketId} is not paused`);
    await lockPair(tx, market);
    const [row] = await tx
      .update(markets)
      .set({ pausedAt: null, pausedBy: null, pauseReason: null })
      .where(eq(markets.id, marketId))
      .returning();
    await record(tx, marketId, 'resumed', actorId, reason);
    return row;
  });
  events.log('market.resumed', { accountId: actorId, marketId });
  return resumed;
}

/** What a void paid: each refunded account's refund, and what went back to the creator. */
export interface Voided {
  market: schema.Market;
  refunds: { accountId: string; refundMicro: bigint }[];
  creatorMicro: bigint;
  /** True when the maker couldn't pay every refund in full and each was cut in proportion. */
  prorated: boolean;
}

/**
 * Void a market (an admin's action, issue #16): end it for good without an
 * outcome. Irreversible. Paused or not, before or after its due date; not
 * once resolved.
 *
 * The money, all from the market's maker, nothing from the treasury:
 *
 *  1. Each account gets back what it put in net, the cost of its buys minus
 *     the proceeds of its sells, if that is more than 0. Its shares are gone.
 *  2. What the maker has left goes to the creator: the collateral, less what
 *     traders who sold above cost took out.
 *
 * The maker holds the collateral plus every account's net, so (1) is paid in
 * full unless the net sellers took out more than the collateral. That can
 * happen: one trader's profit can come from another trader's loss, not only
 * from the collateral. Then the maker's whole balance is shared out in
 * proportion to what each account is owed, rounded down, the creator gets
 * the few micro-units left, and `prorated` is true. Supply is conserved
 * either way.
 *
 * Locks: the market, its positions (in account order, as `resolve`), then
 * every account it pays and the maker, in id order.
 */
export async function voidMarket(
  marketId: string,
  actorId: string,
  reason: string,
  database: Db = getDb(),
): Promise<Voided> {
  const voided = await database.transaction(async (tx) => {
    const market = await lockMarket(tx, marketId);
    requireNotEnded(market);
    const board = await readBoard(tx, market);
    const outcomeIds = board.rows.map((r) => r.id);
    await tx
      .select({ accountId: positions.accountId })
      .from(positions)
      .where(inArray(positions.outcomeId, outcomeIds))
      .orderBy(asc(positions.accountId), asc(positions.outcomeId))
      .for('update');

    const net = sql<string>`sum(${orders.costMicro})`;
    const nets = await tx
      .select({ accountId: orders.accountId, netMicro: net })
      .from(orders)
      .where(eq(orders.marketId, marketId))
      .groupBy(orders.accountId)
      .orderBy(asc(orders.accountId));
    const owed = nets
      .map((n) => ({ accountId: n.accountId, owedMicro: BigInt(n.netMicro) }))
      .filter((n) => n.owedMicro > 0n);

    const ids = [...new Set([market.makerAccountId, market.createdBy, ...owed.map((o) => o.accountId)])];
    const locked = await tx
      .select()
      .from(accounts)
      .where(inArray(accounts.id, ids))
      .orderBy(asc(accounts.id))
      .for('update');
    const maker = locked.find((a) => a.id === market.makerAccountId);
    if (!maker) throw new EngineError('invalid_market', `market ${marketId} has no maker`);
    const heldMicro = maker.balanceMicro;

    const totalOwed = owed.reduce((sum, o) => sum + o.owedMicro, 0n);
    const prorated = totalOwed > heldMicro;
    const refunds = owed.map((o) => ({
      accountId: o.accountId,
      refundMicro: prorated ? (o.owedMicro * heldMicro) / totalOwed : o.owedMicro,
    }));
    for (const r of refunds) {
      if (r.refundMicro === 0n) continue;
      await credit(tx, market.makerAccountId, -r.refundMicro, 'refund', { marketId });
      await credit(tx, r.accountId, r.refundMicro, 'refund', { marketId });
    }
    const creatorMicro = heldMicro - refunds.reduce((sum, r) => sum + r.refundMicro, 0n);
    if (creatorMicro > 0n) {
      await credit(tx, market.makerAccountId, -creatorMicro, 'refund', { marketId });
      await credit(tx, market.createdBy, creatorMicro, 'refund', { marketId });
    }
    await tx.update(positions).set({ sharesMicro: 0n }).where(inArray(positions.outcomeId, outcomeIds));

    const [row] = await tx
      .update(markets)
      .set({
        status: 'voided',
        voidedAt: new Date(),
        voidedBy: actorId,
        voidReason: reason,
        pausedAt: null,
        pausedBy: null,
        pauseReason: null,
      })
      .where(eq(markets.id, marketId))
      .returning();
    await record(tx, marketId, 'voided', actorId, reason);
    return { market: row, refunds, creatorMicro, prorated };
  });
  events.log('market.voided', { accountId: actorId, marketId });
  return voided;
}
