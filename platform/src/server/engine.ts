import { randomBytes } from 'node:crypto';
import { and, asc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation, pgConstraint } from '@/db/errors';
import * as schema from '@/db/schema';
import {
  accounts,
  challenges,
  marketAdminEvents,
  markets,
  orders,
  outcomes,
  positions,
  submissions,
} from '@/db/schema';
import { creatorPayout, tradeFeeMicro } from '@/lib/fee';
import { MAX_MARKET_COLLATERAL_MICRO } from '@/lib/market-depth';
import { unitsToMicro } from '@/lib/money';
import { redeemedBy, redeemPays, type Held, type Side } from '@/lib/redeem';
import { TRADING_BARRED_MESSAGE, tradingBarred } from '@/lib/staff';
import { EngineError } from './errors';
import * as events from './events';
import { runFade } from './book-fade';
import { recordShadowFill } from './book-shadow';
import { getMaker, type MakerState, type MarketMaker } from './makers';
import { queueResolutionMail } from './market-mails';
import { participate, takenPartAt } from './participants';
import { credit, lockAccounts, type Db, type Executor } from './ledger';
import { problemForChallenge } from './problems';
import { getCreatorFeeShareBps, getDefaultMarketMaker, getTradeFeeBps } from './settings';
import { requireCurrent } from './verifier-deprecation';

/**
 * The engine. **The only module that writes market state** (`markets`,
 * `outcomes`, `orders`, `positions`, and the ledger rows they cause). Ported
 * from acceptodds via qedmarket; what differs is where the money comes from
 * and how a market ends.
 *
 * ## How the money moves, and why it is conserved
 *
 * Every market has its own **maker account** (`markets.maker_account_id`), and
 * the maker's balance is always the pool its **market maker** needs for the
 * market's state (`makers/`, `markets.maker`, issue #408: the engine asks
 * `getMaker(market.maker)` and knows nothing of which it got), plus the fee pot.
 * For the LMSR the pool is `C(q)`, the cost function's current value:
 *
 *   - at creation the creator pays the collateral `C(0) = b·ln 2` into the
 *     maker (specs/platform.md), the default or what they chose (issue #386),
 *     or the treasury pays the default for a creator's free creation (#381);
 *   - every trade moves its cost between the trader and the maker;
 *   - a trade's fee, a setting (`lib/fee.ts`, issue #408), moves from the trader to
 *     the maker too, into the market's fee pot, which the maker's price and state
 *     never see; a redeem and a settlement pay no fee;
 *   - a YES and a NO share held together are redeemed for 1 credit a pair, in the
 *     order that made the pair (issue #218): the maker pays it and its shares fall
 *     by (1, 1), and `C(q − (1, 1)) = C(q) − 1`, so its balance falls by exactly
 *     what it paid and the price does not move;
 *   - at resolution the maker pays 1 credit per winning share, which is at
 *     most `C(q)`, and what is left goes back to whoever funded the market (its creator, or the treasury for a free
 *     creation), with what the fee pot owes it (`creatorPayout`); the rest of the pot goes to the treasury;
 *   - when an admin voids a market (`voidMarket`), every order is reversed:
 *     the maker refunds what each account put in net, fees included, and the
 *     funder's collateral, takes back realised gains, and the treasury covers
 *     what can't be taken back. No fee survives.
 *
 * `b` is fixed at creation and never changes. Every movement is a balanced
 * pair of ledger rows, so the sum of all balances is exactly what was granted
 * and never moves, and the maker never goes negative.
 *
 * A fill of an LMSR market also writes a shadow row, what the book would have charged (`book-shadow.ts`, issue
 * #219): a record in the same transaction that moves no money and that a failure cannot take the trade with it.
 *
 * ## Lock order
 *
 * Market rows before account rows, always. Two transactions that took them the
 * other way round would deadlock. Several account rows are locked together, in
 * id order (`lockAccounts`), before any of them is credited: a trade's trader
 * and maker, a settlement's winners, maker and funder, a transfer's two sides.
 * (A new market's maker is a row only its own transaction can see.)
 * A pause or resume also takes the lock of the
 * market's (challenge, verifier) pair (`lockPair`) after the market's, which is
 * what starting a submission's run takes (`submissions.ts`). Storing a submission
 * takes a share of the rows of the markets it counts for before anything else
 * (`lockCounted`, issue #205), so settlement waits for it, and they for settlement.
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
  /**
   * The fee on the cash of the trade (issue #408), at the setting now: paid on top of `costMicro` for a buy, taken out
   * of the proceeds for a sell. 0 while the fee is 0. Never part of the market maker's cost or price.
   */
  feeMicro: bigint;
  priceBefore: number;
  priceAfter: number;
  /**
   * The YES and NO pairs the order closes (issue #218), in micro-shares of each outcome: all the pairs the account
   * holds once it is filled. A quote knows them only for a given account.
   */
  redeemedPairsMicro: bigint;
  /** What the pairs pay: exactly 1 credit each, with no fee. Paid in the order's transaction, on top of its cost. */
  redeemPayoutMicro: bigint;
}

/** A trade as priced by the market maker alone, before the fee and what the account holds are known. */
type Priced = Omit<Quote, 'feeMicro' | 'redeemedPairsMicro' | 'redeemPayoutMicro'>;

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
  /** Outcome rows in `ordinal` order. */
  rows: schema.Outcome[];
  /** The market's maker (`markets.maker`) and what it prices from now. */
  maker: MarketMaker;
  state: MakerState;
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
  const maker = getMaker(market.maker);
  return {
    rows,
    maker,
    state: maker.stateOf(
      market.b,
      rows.map((r) => r.sharesMicro),
      market.makerParams,
    ),
  };
}

async function lockMarket(tx: Executor, marketId: string): Promise<schema.Market> {
  const [market] = await tx.select().from(markets).where(eq(markets.id, marketId)).for('update');
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  return market;
}

/**
 * Check the trader or creator under the account lock. A ban takes the same lock (issue #80), so a request
 * already past the API check can't slip in after a ban commits. Admins are also refused (#335).
 */
function requireTradingAccount(account: schema.Account | undefined, accountId: string): schema.Account {
  if (!account) throw new EngineError('not_found', `no account ${accountId}`);
  if (account.bannedAt) throw new EngineError('account_banned', 'this account is banned: it can read, but not write');
  if (tradingBarred(account)) throw new EngineError('admin_cannot_trade', TRADING_BARRED_MESSAGE);
  return account;
}

/**
 * The account can pay `costMicro`, with what the same order redeems (issue #218) paying it back: buying the side
 * opposite to one's holding is the sale of that holding, which needs no cash.
 */
function requireBalance(account: schema.Account, costMicro: bigint, redeemMicro = 0n, feeMicro = 0n): void {
  if (account.balanceMicro + redeemMicro < costMicro) {
    throw new EngineError('insufficient_balance', 'not enough money', {
      // What it needs: the cost with the fee on it, when there is one (issue #408).
      costMicro: costMicro.toString(),
      balanceMicro: account.balanceMicro.toString(),
      ...(redeemMicro > 0n ? { redeemMicro: redeemMicro.toString() } : {}),
      ...(feeMicro > 0n ? { feeMicro: feeMicro.toString() } : {}),
    });
  }
}

/** What an account holds of the market's YES and NO, from its position rows: nothing for a row it never had. */
function heldOf(board: Board, rows: { outcomeId: string; sharesMicro: bigint }[]): Held {
  const of = (ordinal: number) => rows.find((r) => r.outcomeId === board.rows[ordinal].id)?.sharesMicro ?? 0n;
  return { yes: of(0), no: of(1) };
}

/** Which side an outcome row is: the engine's two outcomes are YES then NO, in ordinal order (`readBoard`). */
function sideOf(board: Board, index: number): Side {
  return board.rows[index].label as Side;
}

// ---------------------------------------------------------------------------
// creating a market
// ---------------------------------------------------------------------------

/**
 * The collateral a market needs by default, and the least a creator may pay: the market maker's maximum
 * loss, `b · ln 2` (specs/platform.md). A creator may choose more, up to `MAX_MARKET_COLLATERAL_MICRO`
 * (`CreateMarketInput.collateralMicro`, issue #386); a larger collateral is a larger `b`, a deeper market.
 */
export function marketCollateralMicro(): bigint {
  const raw = process.env.MARKET_COLLATERAL_MICRO?.trim();
  return raw ? BigInt(raw) : unitsToMicro(100);
}

function giftEligible(account: schema.Account): boolean {
  return (
    account.freeMarketCreations > 0 && !account.isHouse && !account.isPlatform && !account.isAdmin && !account.bannedAt
  );
}

async function fundedGiftTreasury(database: Executor, collateralMicro: bigint) {
  const [treasury] = await database
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.handle, TREASURY_HANDLE), gte(accounts.balanceMicro, collateralMicro)));
  return treasury;
}

/**
 * A free creation covers the usual collateral only (#381, #386): a creator who chooses more pays all of it and keeps
 * the creation.
 */
function giftCovers(collateralMicro: bigint): boolean {
  return collateralMicro === marketCollateralMicro();
}

/**
 * Whether the account can currently open a gift market, for the usual collateral or the `collateralMicro` asked
 * (a larger one is never a gift). Opening checks again under the locks.
 */
export async function marketGiftAvailable(
  account: schema.Account,
  database: Executor = getDb(),
  collateralMicro: bigint = marketCollateralMicro(),
): Promise<boolean> {
  return (
    giftCovers(collateralMicro) &&
    giftEligible(account) &&
    (await fundedGiftTreasury(database, collateralMicro)) !== undefined
  );
}

export function requireMarketGift(available: boolean): void {
  if (!available)
    throw new EngineError(
      'market_gift_unavailable',
      'a free market is no longer available and no collateral was charged',
    );
}

/**
 * The most a creator may put in: `MAX_MARKET_COLLATERAL_MICRO` (issue #386). An operator who raises the default above it
 * doesn't close the door on everyone: the default is then the most too.
 */
export function maxMarketCollateralMicro(): bigint {
  const least = marketCollateralMicro();
  return least > MAX_MARKET_COLLATERAL_MICRO ? least : MAX_MARKET_COLLATERAL_MICRO;
}

/**
 * The collateral a creator asked for, or the default, checked against the limits: at least the default, at most
 * `maxMarketCollateralMicro()` (issue #386). The creator's balance is checked under the lock, in `insertMarket`.
 */
export function chosenCollateralMicro(asked?: bigint | null): bigint {
  const least = marketCollateralMicro();
  const most = maxMarketCollateralMicro();
  const collateral = asked ?? least;
  if (collateral < least || collateral > most) {
    throw new EngineError('invalid_collateral', `the collateral is at least ${least} and at most ${most} micro-units`, {
      minMicro: least.toString(),
      maxMicro: most.toString(),
    });
  }
  return collateral;
}

export interface CreateMarketInput {
  /** The problem it goes under; by default its challenge's (`problemForChallenge`). */
  problemId?: string;
  challengeId: string;
  /** If given, it must be the challenge's. */
  verifierId?: string;
  dueAt: Date;
  creatorId: string;
  requireGift?: boolean;
  /** Defaults to the challenge's slug and the due date. */
  slug?: string;
  /**
   * What the creator puts in, which fixes `b = collateral / ln 2` (issue #386). By default, and at least,
   * `marketCollateralMicro()`; at most `MAX_MARKET_COLLATERAL_MICRO`, and never more than the creator holds.
   */
  collateralMicro?: bigint;
  /**
   * The type of market maker (`makers/`), by default the setting `default_market_maker` (issue #408). Not something a
   * creator picks: no API asks for it. For the seed and the tests.
   */
  maker?: string;
  now?: Date;
}

/**
 * Open a market on (challenge, verifier, due date), funded by its creator's collateral (or by the treasury, for a
 * free creation, #381). The market maker of the type the settings give (issue #408) sizes it
 * from the collateral, and what it needs never changes (for the LMSR, `b`).
 */
export async function createMarket(input: CreateMarketInput, database: Db = getDb()) {
  const now = input.now ?? new Date();
  if (!(input.dueAt.getTime() > now.getTime())) {
    throw new EngineError('invalid_due_date', 'the due date must be in the future');
  }

  // The collateral fixes the maker's size (for the LMSR C(0, b) = b·ln 2), and the creator pays exactly the collateral.
  const collateralMicro = chosenCollateralMicro(input.collateralMicro);
  const makerType = input.maker ?? (await getDefaultMarketMaker(database));
  // What the maker freezes besides `b` (the book's levels, as integers, #219) is stored with the market.
  const { b, params } = getMaker(makerType).open(collateralMicro);
  // The creator's share of the fees is what the setting is now, and stays so for this market (issue #408).
  const creatorFeeShareBps = await getCreatorFeeShareBps(database);

  const [challenge] = await database.select().from(challenges).where(eq(challenges.id, input.challengeId));
  if (!challenge) throw new EngineError('not_found', `no challenge ${input.challengeId}`);
  if (challenge.blockedReason !== null) {
    throw new EngineError('challenge_blocked', `this challenge is blocked: ${challenge.blockedReason}`);
  }
  if (input.verifierId && input.verifierId !== challenge.verifierId) {
    throw new EngineError('invalid_market', 'the challenge is for another verifier');
  }
  // A deprecated verifier takes no new markets; those on it go on (issue #154).
  await requireCurrent(database, challenge.verifierId);
  await requireUnsolved(database, challenge.id, challenge.verifierId);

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
        makerParams: params ?? null,
        collateralMicro,
        makerType,
        creatorFeeShareBps,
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

/**
 * A solved challenge takes no new markets: once a submission on it has passed, by any due date, the answer is
 * known and public (issue #144), and a market on it could only resolve YES. Its open markets resolve YES by
 * themselves (`verification/outcome.ts`) and stop trading (`requireUndecided`).
 */
export async function requireUnsolved(database: Executor, challengeId: string, verifierId: string): Promise<void> {
  const [passed] = await database
    .select({ id: submissions.id })
    .from(submissions)
    .where(
      and(
        eq(submissions.challengeId, challengeId),
        eq(submissions.verifierId, verifierId),
        eq(submissions.status, 'passed'),
      ),
    )
    .limit(1);
  if (passed) {
    throw new EngineError('challenge_solved', 'this challenge is already solved: a submission on it has passed', {
      submissionId: passed.id,
    });
  }
}

async function insertMarket(
  database: Db,
  input: CreateMarketInput & {
    problemId: string;
    verifierId: string;
    slug: string;
    b: number;
    makerParams: string | null;
    collateralMicro: bigint;
    makerType: string;
    creatorFeeShareBps: number;
  },
) {
  return database.transaction(async (tx) => {
    const treasury = giftCovers(input.collateralMicro)
      ? await fundedGiftTreasury(tx, input.collateralMicro)
      : undefined;
    const locked = await lockAccounts(tx, treasury ? [input.creatorId, treasury.id] : [input.creatorId]);
    const creator = requireTradingAccount(
      locked.find((account) => account.id === input.creatorId),
      input.creatorId,
    );
    const sponsor = giftEligible(creator)
      ? locked.find((account) => account.id === treasury?.id && account.balanceMicro >= input.collateralMicro)
      : undefined;
    if (input.requireGift) requireMarketGift(sponsor !== undefined);
    const funder = sponsor ?? creator;
    requireBalance(funder, input.collateralMicro);

    const [maker] = await tx
      .insert(accounts)
      .values({ handle: `market:${input.slug}`, displayName: `Maker of ${input.slug}`, isHouse: true })
      .returning();

    const marketMaker = getMaker(input.makerType);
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
        makerParams: input.makerParams,
        collateralMicro: input.collateralMicro,
        collateralSponsorId: sponsor?.id,
        makerAccountId: maker.id,
        maker: marketMaker.type,
        creatorFeeShareBps: input.creatorFeeShareBps,
        createdBy: creator.id,
        headline: marketMaker.yesPrice(marketMaker.stateOf(input.b, [0n, 0n], input.makerParams)),
      })
      .returning();

    const outcomeRows = await tx
      .insert(outcomes)
      .values(OUTCOMES.map((label, ordinal) => ({ marketId: market.id, label, ordinal, sharesMicro: 0n })))
      .returning();

    if (sponsor) {
      await tx
        .update(accounts)
        .set({ freeMarketCreations: creator.freeMarketCreations - 1 })
        .where(eq(accounts.id, creator.id));
    }
    await credit(tx, funder.id, -input.collateralMicro, 'collateral', { marketId: market.id });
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

function priceTrade(board: Board, index: number, sharesMicro: bigint, marketId: string): Priced {
  if (sharesMicro === 0n) throw new EngineError('invalid_size', 'a trade of zero shares is not a trade');
  // The market makers price in numbers: a size past 2^53 can't be priced exactly (issue #48).
  if (sharesMicro > MAX_TRADE_MICRO || sharesMicro < -MAX_TRADE_MICRO) {
    throw new EngineError('invalid_size', `a trade is at most ${MAX_TRADE_MICRO} micro-shares`);
  }
  // The maker rounds the cost once, on the way to the database, in the market's favour (issue #408).
  const { costMicro, priceBefore, priceAfter } = board.maker.quote(board.state, index, sharesMicro);
  // Dust: shares for nothing, or sold for nothing, only clutter the tape (issue #48).
  if (costMicro === 0n) {
    throw new EngineError('invalid_size', 'too small a trade: it would cost 0 $𝕚', {
      sharesMicro: sharesMicro.toString(),
    });
  }
  return {
    marketId,
    outcomeId: board.rows[index].id,
    outcomeLabel: board.rows[index].label,
    sharesMicro,
    costMicro,
    priceBefore,
    priceAfter,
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
  await requireUndecided(database, market);
  const board = await readBoard(database, market);
  const index = outcomeIndex(board, outcomeId, marketId);
  const priced = priceTrade(board, index, sharesMicro, marketId);
  // The fee at the setting now: the same rule and the same number the order below charges (issue #408).
  const feeMicro = tradeFeeMicro(sharesMicro, priced.costMicro, await getTradeFeeBps(database));
  let pairsMicro = 0n;
  if (accountId) {
    const rows = await database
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
    const side = sideOf(board, index);
    requireHeld(held[side], sharesMicro);
    pairsMicro = redeemedBy(held, side, sharesMicro);
  }
  return { ...priced, feeMicro, redeemedPairsMicro: pairsMicro, redeemPayoutMicro: redeemPays(pairsMicro) };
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
 * Trading also stops once a submission that counts for the market has passed,
 * before the market is resolved YES (`verification/outcome.ts`): a pass is
 * public from then on (issue #144), and nobody may buy on it. Read in the
 * order's transaction, after its market lock.
 */
async function requireUndecided(database: Executor, market: typeof markets.$inferSelect): Promise<void> {
  const [passed] = await database
    .select({ id: submissions.id })
    .from(submissions)
    .where(
      and(
        eq(submissions.challengeId, market.challengeId),
        eq(submissions.verifierId, market.verifierId),
        eq(submissions.status, 'passed'),
        lte(submissions.createdAt, market.dueAt),
      ),
    )
    .limit(1);
  if (passed) throw new EngineError('market_not_open', `a submission for market ${market.id} has passed`);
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
    await requireUndecided(tx, market);

    // The trader and the maker, in id order, as every write that moves money between accounts takes them.
    const locked = await lockAccounts(tx, [accountId, market.makerAccountId]);
    const account = requireTradingAccount(
      locked.find((a) => a.id === accountId),
      accountId,
    );
    const board = await readBoard(tx, market);
    const index = outcomeIndex(board, outcomeId, marketId);
    const priced = priceTrade(board, index, sharesMicro, marketId);
    // The fee is on the cash leg and never in the maker's price (issue #408): read under the lock, as the cost is, so
    // that the order pays the fee its quote said unless the setting changed in between.
    const feeMicro = tradeFeeMicro(sharesMicro, priced.costMicro, await getTradeFeeBps(tx));

    // The limit is for the trade alone, as the redeem is paid on top of it: the fee is on top of it too, and is never
    // more than the setting's share of the cost, so a limit set from a quote with a little room covers it.
    if (priced.costMicro > maxCostMicro) {
      throw new EngineError('slippage_exceeded', 'price moved past the limit', {
        costMicro: priced.costMicro.toString(),
        maxCostMicro: maxCostMicro.toString(),
      });
    }
    // Both of the account's rows in this market, in id order: the redeem below reads and lowers both (issue #218).
    const outcomeIds = board.rows.map((r) => r.id);
    const heldRows = await tx
      .select()
      .from(positions)
      .where(and(eq(positions.accountId, accountId), inArray(positions.outcomeId, outcomeIds)))
      .orderBy(asc(positions.outcomeId))
      .for('update');
    const held = heldOf(board, heldRows);
    const side = sideOf(board, index);
    // No naked shorts: that is how a balance goes negative and a maker becomes unable to pay.
    requireHeld(held[side], sharesMicro);
    // The pairs the account holds once this is filled are redeemed, at 1 each, in this transaction (issue #218).
    const pairsMicro = redeemedBy(held, side, sharesMicro);
    const payoutMicro = redeemPays(pairsMicro);
    // What the account pays in cash: the cost and the fee (for a sell, its proceeds less the fee, which never exceeds them).
    requireBalance(account, priced.costMicro + feeMicro, payoutMicro, feeMicro);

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
        feeMicro,
        redeemedMicro: pairsMicro,
        priceBefore: priced.priceBefore,
        priceAfter: priced.priceAfter,
        idempotencyKey,
        via,
      })
      .returning();

    // Shadow mode of the book (issue #219): what the book would have charged for this fill, stored beside the LMSR's.
    // A record, written under the lock held here and never read back by the engine; it cannot fail the trade
    // (`book-shadow.ts`).
    if (board.maker.shadowed) {
      await recordShadowFill(tx, {
        orderId: order.id,
        marketId,
        seq: market.orderCount + 1,
        b: market.b,
        sharesBefore: [board.rows[0].sharesMicro, board.rows[1].sharesMicro],
        index,
        sharesMicro,
        lmsrCostMicro: priced.costMicro,
      });
    }

    const afterState = board.maker.apply(board.state, index, sharesMicro);
    // The reversible fade of the book (issue #219, 7.1): the rule is run on what the real book holds now, under this
    // transaction's lock, and the market's maker state is stored with this order's own update if it changed. A layered
    // book also keeps each layer's position there, which this order moved. The fade moves no money (`book-fade.ts`).
    const nextParams = (await runFade(tx, market, afterState, market.orderCount + 1)) ?? afterState.params ?? null;
    const tradedMicro = priced.costMicro < 0n ? -priced.costMicro : priced.costMicro;
    await tx
      .update(markets)
      .set({
        volumeMicro: sql`${markets.volumeMicro} + ${tradedMicro}`,
        feePotMicro: sql`${markets.feePotMicro} + ${feeMicro}`,
        orderCount: sql`${markets.orderCount} + 1`,
        lastTradeAt: order.createdAt,
        headline: board.maker.yesPrice(afterState),
        ...(nextParams !== (market.makerParams ?? null) ? { makerParams: nextParams } : {}),
      })
      .where(eq(markets.id, marketId));
    await participate(market.problemId, accountId, takenPartAt.order(order.id), tx);

    let balanceAfterMicro = await credit(tx, accountId, -priced.costMicro, 'trade', { orderId: order.id, marketId });
    await credit(tx, market.makerAccountId, priced.costMicro, 'trade', { orderId: order.id, marketId });
    if (feeMicro > 0n) {
      // The fee goes from the trader to the maker's account, into the market's pot (`fee_pot_micro`, counted apart from the
      // pool, which the maker's price and state never see): one pair of rows, so the books still add up.
      balanceAfterMicro = await credit(tx, accountId, -feeMicro, 'fee', { orderId: order.id, marketId });
      await credit(tx, market.makerAccountId, feeMicro, 'fee', { orderId: order.id, marketId });
    }

    const [position] = await tx
      .insert(positions)
      .values({ accountId, outcomeId, sharesMicro })
      .onConflictDoUpdate({
        target: [positions.accountId, positions.outcomeId],
        set: { sharesMicro: sql`${positions.sharesMicro} + ${sharesMicro}` },
      })
      .returning();
    let positionAfterMicro = position.sharesMicro;

    if (pairsMicro > 0n) {
      // The redeem (issue #218): the pairs leave the account's two rows and the market's two counts, and the maker pays
      // 1 each. Its balance falls by what its cost function does, `C(q − (1, 1)) = C(q) − 1` for each pair, so it still
      // holds `C(q)` plus the same dust, and the price (a function of the difference of the two counts) does not move.
      const lowered = await tx
        .update(positions)
        .set({ sharesMicro: sql`${positions.sharesMicro} - ${pairsMicro}` })
        .where(and(eq(positions.accountId, accountId), inArray(positions.outcomeId, outcomeIds)))
        .returning();
      positionAfterMicro = lowered.find((p) => p.outcomeId === outcomeId)!.sharesMicro;
      await tx
        .update(outcomes)
        .set({ sharesMicro: sql`${outcomes.sharesMicro} - ${pairsMicro}` })
        .where(inArray(outcomes.id, outcomeIds));
      balanceAfterMicro = await credit(tx, accountId, payoutMicro, 'redeem', { orderId: order.id, marketId });
      await credit(tx, market.makerAccountId, -payoutMicro, 'redeem', { orderId: order.id, marketId });
    }

    return {
      ...priced,
      feeMicro,
      redeemedPairsMicro: pairsMicro,
      redeemPayoutMicro: payoutMicro,
      orderId: order.id,
      accountId,
      balanceAfterMicro,
      positionAfterMicro,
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
    feeMicro: order.feeMicro,
    priceBefore: order.priceBefore,
    priceAfter: order.priceAfter,
    redeemedPairsMicro: order.redeemedMicro,
    redeemPayoutMicro: redeemPays(order.redeemedMicro),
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
 * position, return what the maker has left to the market's funder, and mark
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
  return resolveIf(marketId, async () => ({ verdict, submissionId }), database);
}

/** How a market resolves: the verdict, and on YES the submission that solved it. */
export interface Resolution {
  verdict: Verdict;
  submissionId: string | null;
}

/**
 * Resolve a market as `decide` says, or leave it open when it says `null`. `decide` runs inside
 * the transaction, after the market's lock and only on an open, unpaused market, so what it reads is
 * what the market resolves on (`verification/outcome.ts`). Idempotent as `resolve`.
 */
export async function resolveIf(
  marketId: string,
  decide: (tx: Executor, market: schema.Market) => Promise<Resolution | null>,
  database: Db = getDb(),
): Promise<boolean> {
  // What the creator doesn't get of the fee pot goes to the treasury (issue #408). Only a market with fees in it needs
  // the treasury, so it is made, if it isn't there, before the lock, as `voidMarket` does, to be locked in id order
  // with the other accounts. A fee that comes in between this look and the lock is the rare case, handled below.
  const [peek] = await database.select({ pot: markets.feePotMicro }).from(markets).where(eq(markets.id, marketId));
  let treasury = peek && peek.pot > 0n ? await treasuryAccount(database) : null;
  const resolved = await database.transaction(async (tx) => {
    const market = await lockMarket(tx, marketId);
    // Checked under the lock: a pause or void that committed first wins.
    if (market.status !== 'open' || market.pausedAt) return false;
    const decided = await decide(tx, market);
    if (!decided) return false;
    const { verdict, submissionId } = decided;
    if (market.feePotMicro > 0n && !treasury) treasury = await treasuryAccount(tx);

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
    // Every account this pays or debits, locked up front in id order: paid one by one, the creator came last
    // whatever its id, and a transfer between two of them deadlocked against it (review of #97).
    const winners = held.filter((p) => p.outcomeId === winner.id && p.sharesMicro > 0n).map((p) => p.accountId);
    const funderId = market.collateralSponsorId ?? market.createdBy;
    await lockAccounts(tx, [
      ...winners,
      market.makerAccountId,
      funderId,
      ...(market.feePotMicro > 0n && treasury ? [treasury.id] : []),
    ]);
    for (const position of held) {
      if (position.outcomeId === winner.id && position.sharesMicro > 0n) {
        await credit(tx, position.accountId, position.sharesMicro, 'settlement', { marketId });
        await credit(tx, market.makerAccountId, -position.sharesMicro, 'settlement', { marketId });
      }
    }
    await tx.update(positions).set({ sharesMicro: 0n }).where(inArray(positions.outcomeId, outcomeIds));
    // Who held it, for the mail after the commit (issue #94): from here on its positions are zero.
    const holders = held.filter((p) => p.sharesMicro > 0n).map((p) => p.accountId);

    // What the market maker has left goes back to the funder (specs/platform.md), and out of the fee pot (issue #408)
    // what repays the creator's loss and its share of the rest; the rest of the pot goes to the treasury. The pot is in
    // the maker's balance but not in what the maker had to hold for the market, which the winners were paid from.
    const [maker] = await tx.select().from(accounts).where(eq(accounts.id, market.makerAccountId));
    const potMicro = market.feePotMicro;
    const remainderMicro = maker.balanceMicro - potMicro;
    if (remainderMicro < 0n) {
      throw new EngineError('invalid_market', `market ${marketId}: its maker holds less than its fee pot`);
    }
    const payout = creatorPayout(market.collateralMicro, remainderMicro, potMicro, market.creatorFeeShareBps);
    if (remainderMicro > 0n) {
      await credit(tx, market.makerAccountId, -remainderMicro, 'settlement', { marketId });
      await credit(tx, funderId, remainderMicro, 'settlement', { marketId });
    }
    const fromPotMicro = payout.repaidMicro + payout.shareMicro;
    if (fromPotMicro > 0n) {
      await credit(tx, market.makerAccountId, -fromPotMicro, 'fee', { marketId });
      await credit(tx, funderId, fromPotMicro, 'fee', { marketId });
    }
    if (payout.treasuryMicro > 0n) {
      await credit(tx, market.makerAccountId, -payout.treasuryMicro, 'fee', { marketId });
      await credit(tx, treasury!.id, payout.treasuryMicro, 'fee', { marketId });
    }

    await tx
      .update(markets)
      .set({
        feePotMicro: 0n,
        status: 'resolved',
        resolvedOutcomeId: winner.id,
        resolvedSubmissionId: verdict === 'yes' ? submissionId : null,
        resolvedAt: new Date(),
        headline: verdict === 'yes' ? 1 : 0,
      })
      .where(eq(markets.id, marketId));
    await queueResolutionMail(tx, market.problemId, marketId, holders, verdict === 'yes' && submissionId !== null);
    return true;
  });

  if (resolved) events.log('market.resolved', { marketId });
  return resolved;
}

/**
 * What a market's maker has to hold for its state (for the LMSR `C(q)`), in micro-units. While the market is open, the
 * maker's balance is this plus the rounding of its orders plus the fee pot.
 */
export async function makerValueMicro(marketId: string, database: Db = getDb()): Promise<bigint> {
  const [market] = await database.select().from(markets).where(eq(markets.id, marketId));
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  const board = await readBoard(database, market);
  return board.maker.poolMicro(board.state);
}

// ---------------------------------------------------------------------------
// pause, resume and void (issue #16)
// ---------------------------------------------------------------------------

export type MarketAction = (typeof marketAdminEvents.action.enumValues)[number];
/** Why a market is paused: by hand, or because its verifier or its challenge was blocked. */
export type PauseCause = NonNullable<schema.Market['pausedFor']>;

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
 * date, until it is resumed. Works before and after the due date. Under the
 * market's lock, so a trade either filled before it or is refused. `cause`:
 * by hand, or because its verifier or challenge was blocked (`market-admin.ts`).
 */
export async function pauseMarket(
  marketId: string,
  actorId: string,
  reason: string,
  database: Db = getDb(),
  cause: PauseCause = 'admin',
): Promise<schema.Market> {
  const paused = await database.transaction(async (tx) => {
    const market = await lockMarket(tx, marketId);
    requireNotEnded(market);
    if (market.pausedAt) throw new EngineError('market_paused', `market ${marketId} is already paused`);
    await lockPair(tx, market);
    const [row] = await tx
      .update(markets)
      .set({ pausedAt: new Date(), pausedBy: actorId, pauseReason: reason, pausedFor: cause })
      .where(eq(markets.id, marketId))
      .returning();
    await record(tx, marketId, 'paused', actorId, reason);
    return row;
  });
  events.log('market.paused', { accountId: actorId, marketId });
  return paused;
}

/**
 * Resume a paused market: trading goes on until the due date, and its held
 * submissions and its settling can go on, which the caller starts
 * (`market-admin.ts`). A pause that began before the due date moves it out
 * by the pause's length (M1ngXU's review of #132), so traders get back the
 * time they couldn't trade and provers the time their runs were held. With
 * `onlyIf`, a market paused for another cause is left as it is (`null`).
 */
export async function resumeMarket(
  marketId: string,
  actorId: string,
  reason: string,
  database: Db = getDb(),
  onlyIf?: PauseCause,
): Promise<schema.Market | null> {
  const resumed = await database.transaction(async (tx) => {
    const market = await lockMarket(tx, marketId);
    requireNotEnded(market);
    if (!market.pausedAt) throw new EngineError('market_not_paused', `market ${marketId} is not paused`);
    if (onlyIf && market.pausedFor !== onlyIf) return null;
    await lockPair(tx, market);
    const now = new Date();
    const lost = now.getTime() - market.pausedAt.getTime();
    const dueAt = market.pausedAt < market.dueAt ? new Date(market.dueAt.getTime() + lost) : market.dueAt;
    const [row] = await tx
      .update(markets)
      .set({ pausedAt: null, pausedBy: null, pauseReason: null, pausedFor: null, dueAt })
      .where(eq(markets.id, marketId))
      .returning();
    await record(tx, marketId, 'resumed', actorId, reason);
    return row;
  });
  if (resumed) events.log('market.resumed', { accountId: actorId, marketId });
  return resumed;
}

/**
 * Keeps a market paused under another cause: when its verifier is unblocked
 * while its challenge still is (or the other way round), it stays paused,
 * now for the block that remains. Returns whether it changed anything.
 */
export async function repause(
  marketId: string,
  from: PauseCause,
  to: PauseCause,
  reason: string,
  database: Db = getDb(),
): Promise<boolean> {
  const [row] = await database
    .update(markets)
    .set({ pausedFor: to, pauseReason: reason })
    .where(and(eq(markets.id, marketId), eq(markets.status, 'open'), eq(markets.pausedFor, from)))
    .returning({ id: markets.id });
  return row !== undefined;
}

/** The house's account that covers what a void can't take back (issue #16). Its handle can't be a person's. */
export const TREASURY_HANDLE = 'house:treasury';

/** The treasury's account, made the first time it is needed. */
export async function treasuryAccount(database: Executor = getDb()): Promise<schema.Account> {
  const find = () => database.select().from(accounts).where(eq(accounts.handle, TREASURY_HANDLE));
  const [known] = await find();
  if (known) return known;
  await database
    .insert(accounts)
    .values({ handle: TREASURY_HANDLE, displayName: 'Treasury', isHouse: true })
    .onConflictDoNothing();
  return (await find())[0];
}

/**
 * What a void moves, account by account. A void reverses every order of the
 * market (M1ngXU's review of #132): each account's stake is what it paid in
 * net, the cost of its buys minus the proceeds of its sells and minus what its
 * redeems paid it (issue #218), plus the fees it paid (issue #408), and for the
 * funder also the collateral.
 *
 *  - a positive stake is paid back in full (`refunds`; the creator's is in
 *    `creatorMicro`);
 *  - a negative stake, a realised gain, is taken back, as far as the
 *    account's balance goes (`clawbacks`);
 *  - what can't be taken back is the `shortfallMicro`, which the treasury
 *    pays (real-yfprojects's decision on #132), so that every refund is whole.
 *
 * The maker holds the collateral plus every account's net, so it pays the
 * rest exactly and ends at 0. Supply is conserved: the treasury's balance
 * falls by what the gainers keep.
 */
export interface VoidPlan {
  refunds: { accountId: string; handle: string; refundMicro: bigint }[];
  clawbacks: { accountId: string; handle: string; owedMicro: bigint; collectedMicro: bigint }[];
  creatorMicro: bigint;
  shortfallMicro: bigint;
  makerMicro: bigint;
}

async function planVoid(ex: Executor, market: schema.Market, lock: boolean): Promise<VoidPlan> {
  // A redeem paid the account out of the pool already, so it is not paid back again: the pool holds the collateral
  // and each account's net, redeems included. Its fees are in the maker's account too (the market's fee pot), and the
  // account gets them back with its cost: no fee survives a void, and the creator is paid nothing from the pot (#408).
  const net = sql<string>`sum(${orders.costMicro} + ${orders.feeMicro} - ${orders.redeemedMicro})`;
  const nets = await ex
    .select({ accountId: orders.accountId, netMicro: net })
    .from(orders)
    .where(eq(orders.marketId, market.id))
    .groupBy(orders.accountId)
    .orderBy(asc(orders.accountId));
  const stakes = new Map(nets.map((n) => [n.accountId, BigInt(n.netMicro)]));
  const funderId = market.collateralSponsorId ?? market.createdBy;
  stakes.set(funderId, (stakes.get(funderId) ?? 0n) + market.collateralMicro);

  const ids = [...new Set([market.makerAccountId, ...stakes.keys()])];
  if (lock) ids.push((await treasuryAccount(ex)).id);
  const query = ex.select().from(accounts).where(inArray(accounts.id, ids)).orderBy(asc(accounts.id));
  const rows = lock ? await query.for('update') : await query;
  const byId = new Map(rows.map((a) => [a.id, a]));
  const maker = byId.get(market.makerAccountId);
  if (!maker) throw new EngineError('invalid_market', `market ${market.id} has no maker`);

  const refunds: VoidPlan['refunds'] = [];
  const clawbacks: VoidPlan['clawbacks'] = [];
  let creatorMicro = 0n;
  for (const [accountId, stake] of [...stakes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const account = byId.get(accountId)!;
    if (stake > 0n) {
      if (accountId === market.createdBy) creatorMicro = stake;
      else refunds.push({ accountId, handle: account.handle, refundMicro: stake });
    } else if (stake < 0n) {
      const owedMicro = -stake;
      const collectedMicro = account.balanceMicro < owedMicro ? max0(account.balanceMicro) : owedMicro;
      clawbacks.push({ accountId, handle: account.handle, owedMicro, collectedMicro });
    }
  }
  const paidOut = refunds.reduce((sum, r) => sum + r.refundMicro, creatorMicro);
  const collected = clawbacks.reduce((sum, c) => sum + c.collectedMicro, 0n);
  const shortfallMicro = max0(paidOut - maker.balanceMicro - collected);
  return { refunds, clawbacks, creatorMicro, shortfallMicro, makerMicro: maker.balanceMicro };
}

function max0(x: bigint): bigint {
  return x > 0n ? x : 0n;
}

/** An admin who traded in a market, or opened it, must leave voiding it to another admin. */
async function hasStake(ex: Executor, market: schema.Market, actorId: string): Promise<boolean> {
  if (market.createdBy === actorId) return true;
  const [traded] = await ex
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.marketId, market.id), eq(orders.accountId, actorId)))
    .limit(1);
  return traded !== undefined;
}

/** What voiding a market would move now, for the admin to see before confirming (`GET /markets/{id}/void/preview`). */
export async function previewVoid(
  marketId: string,
  actorId: string,
  database: Db = getDb(),
): Promise<VoidPlan & { stake: boolean }> {
  const [market] = await database.select().from(markets).where(eq(markets.id, marketId));
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  requireNotEnded(market);
  return { ...(await planVoid(database, market, false)), stake: await hasStake(database, market, actorId) };
}

export interface Voided extends VoidPlan {
  market: schema.Market;
}

/**
 * Void a market (an admin's action, issue #16): end it for good without an
 * outcome, reversing every order (`VoidPlan`). Irreversible. Paused or not,
 * before or after its due date; not once resolved.
 *
 * Refused with `admin_has_stake` when the admin traded in it or opened it:
 * another admin must void it, and the attempt is recorded (`void_refused`).
 * Refused with `void_shortfall` when the treasury would have to pay more than
 * `maxShortfallMicro`, the shortfall the admin was shown and accepted.
 *
 * Locks: the market, its positions (in account order, as `resolve`), then
 * every account it moves money for, the maker and the treasury, in id order.
 */
export async function voidMarket(
  marketId: string,
  actorId: string,
  reason: string,
  database: Db = getDb(),
  maxShortfallMicro = 0n,
): Promise<Voided> {
  // Made before the lock, so that it is locked in id order with the others.
  const treasury = await treasuryAccount(database);
  let voided: Voided;
  try {
    voided = await database.transaction(async (tx) => {
      const market = await lockMarket(tx, marketId);
      requireNotEnded(market);
      if (await hasStake(tx, market, actorId)) {
        throw new EngineError('admin_has_stake', 'you traded in this market or opened it: another admin must void it');
      }
      const board = await readBoard(tx, market);
      const outcomeIds = board.rows.map((r) => r.id);
      await tx
        .select({ accountId: positions.accountId })
        .from(positions)
        .where(inArray(positions.outcomeId, outcomeIds))
        .orderBy(asc(positions.accountId), asc(positions.outcomeId))
        .for('update');

      const plan = await planVoid(tx, market, true);
      if (plan.shortfallMicro > maxShortfallMicro) {
        throw new EngineError(
          'void_shortfall',
          `voiding needs ${plan.shortfallMicro} micro-units from the treasury, more than the ${maxShortfallMicro} accepted`,
          { shortfallMicro: plan.shortfallMicro.toString(), maxShortfallMicro: maxShortfallMicro.toString() },
        );
      }
      const maker = market.makerAccountId;
      const move = async (from: string, to: string, amount: bigint) => {
        if (amount === 0n) return;
        await credit(tx, from, -amount, 'refund', { marketId });
        await credit(tx, to, amount, 'refund', { marketId });
      };
      // Into the maker first, so it never goes below 0.
      for (const c of plan.clawbacks) await move(c.accountId, maker, c.collectedMicro);
      await move(treasury.id, maker, plan.shortfallMicro);
      for (const r of plan.refunds) await move(maker, r.accountId, r.refundMicro);
      await move(maker, market.createdBy, plan.creatorMicro);
      await tx.update(positions).set({ sharesMicro: 0n }).where(inArray(positions.outcomeId, outcomeIds));

      const [row] = await tx
        .update(markets)
        .set({
          // The refunds above paid the fees back out of the maker's account: nothing is left in the pot.
          feePotMicro: 0n,
          status: 'voided',
          voidedAt: new Date(),
          voidedBy: actorId,
          voidReason: reason,
          pausedAt: null,
          pausedBy: null,
          pauseReason: null,
          pausedFor: null,
        })
        .where(eq(markets.id, marketId))
        .returning();
      await record(tx, marketId, 'voided', actorId, reason);
      return { ...plan, market: row };
    });
  } catch (err) {
    if (err instanceof EngineError && err.code === 'admin_has_stake') {
      // Flagged for the other admins: kept although the void was refused.
      await record(database, marketId, 'void_refused', actorId, reason);
      events.log('market.void_refused', { accountId: actorId, marketId });
    }
    throw err;
  }
  events.log('market.voided', { accountId: actorId, marketId });
  return voided;
}
