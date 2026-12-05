import { and, asc, eq, lte } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { markets, outcomes, submissions } from '@/db/schema';
import type { Held, Side } from '@/lib/redeem';
import { MARKET_OPENING_BARRED_MESSAGE, marketOpeningBarred, TRADING_BARRED_MESSAGE, tradingBarred } from '@/lib/staff';
import { EngineError } from './errors';
import { getMaker, type MakerState, type MarketMaker } from './makers';
import type { Executor } from './ledger';

/**
 * What every write to a market shares (issue #219): the types of a quote and a fill, the market's share vector as its
 * maker reads it, the market's lock, the checks that an account may trade and that a market is open, and the small
 * rules a trade and a limit order both keep. Moved out of `engine.ts` so that the engine (which prices and writes the
 * market-maker side of a trade) and `limit-orders.ts` (which matches resting orders before it) can both use it without
 * importing each other. `engine.ts` re-exports what other modules import from it.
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

export interface Board {
  /** Outcome rows in `ordinal` order. */
  rows: schema.Outcome[];
  /** The market's maker (`markets.maker`) and what it prices from now. */
  maker: MarketMaker;
  state: MakerState;
}

export async function readBoard(ex: Executor, market: schema.Market): Promise<Board> {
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

export async function lockMarket(tx: Executor, marketId: string): Promise<schema.Market> {
  const [market] = await tx.select().from(markets).where(eq(markets.id, marketId)).for('update');
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  return market;
}

/**
 * Check the trader or creator under the account lock. A ban takes the same lock (issue #80), so a request
 * already past the API check can't slip in after a ban commits. Admins are also refused (#335).
 */
export function requireTradingAccount(
  account: schema.Account | undefined,
  accountId: string,
  action: 'trade' | 'open_market' = 'trade',
): schema.Account {
  if (!account) throw new EngineError('not_found', `no account ${accountId}`);
  if (account.bannedAt) throw new EngineError('account_banned', 'this account is banned: it can read, but not write');
  if (action === 'open_market' ? marketOpeningBarred(account) : tradingBarred(account)) {
    throw new EngineError(
      'admin_cannot_trade',
      action === 'open_market' ? MARKET_OPENING_BARRED_MESSAGE : TRADING_BARRED_MESSAGE,
    );
  }
  return account;
}

/**
 * The account can pay `costMicro`, with what the same order redeems (issue #218) paying it back: buying the side
 * opposite to one's holding is the sale of that holding, which needs no cash.
 */
export function requireBalance(account: schema.Account, costMicro: bigint, redeemMicro = 0n, feeMicro = 0n): void {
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

/** The frozen ticket's signed cash bound includes fees, before any redemption. */
export function requireTotalBound(costMicro: bigint, feeMicro: bigint, maxTotalMicro?: bigint): void {
  const total = costMicro + feeMicro;
  if (maxTotalMicro !== undefined && total > maxTotalMicro) {
    throw new EngineError('slippage_exceeded', 'total including fees moved past the confirmed price', {
      totalMicro: total.toString(),
      maxTotalMicro: maxTotalMicro.toString(),
    });
  }
}

/** What an account holds of the market's YES and NO, from its position rows: nothing for a row it never had. */
export function heldOf(board: Board, rows: { outcomeId: string; sharesMicro: bigint }[]): Held {
  const of = (ordinal: number) => rows.find((r) => r.outcomeId === board.rows[ordinal].id)?.sharesMicro ?? 0n;
  return { yes: of(0), no: of(1) };
}

/** Which side an outcome row is: the engine's two outcomes are YES then NO, in ordinal order (`readBoard`). */
export function sideOf(board: Board, index: number): Side {
  return board.rows[index].label as Side;
}

export function outcomeIndex(board: Board, outcomeId: string, marketId: string): number {
  const index = board.rows.findIndex((r) => r.id === outcomeId);
  if (index < 0) throw new EngineError('not_found', `outcome ${outcomeId} is not on market ${marketId}`);
  return index;
}

/** No naked shorts: an unbacked short takes proceeds now and owes later. */
export function requireHeld(heldMicro: bigint, sharesMicro: bigint): void {
  if (sharesMicro < 0n && heldMicro + sharesMicro < 0n) {
    throw new EngineError('insufficient_shares', 'cannot sell more shares than are held', {
      heldMicro: heldMicro.toString(),
      sellingMicro: (-sharesMicro).toString(),
    });
  }
}

/** Trading stops at the due date, and while an admin has paused it; the market resolves once its submissions are verified. */
export function requireTradable(market: typeof markets.$inferSelect, now: Date): void {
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
export async function requireUndecided(database: Executor, market: typeof markets.$inferSelect): Promise<void> {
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
