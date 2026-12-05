import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import * as schema from '@/db/schema';
import { accounts, markets, outcomes, problems, restingOrders } from '@/db/schema';
import { planBookMigration, type BookMigration } from '@/lib/book-migration';
import { lockMarket, requireUndecided } from './engine-core';
import { EngineError } from './errors';
import * as events from './events';
import type { Db, Executor } from './ledger';
import { runForMarket } from './market-runner';
import { getMaker, isMakerType } from './makers';
import { BOOK_TYPE } from './makers/book';
import { storeReference } from './reference';

/**
 * An admin moves a running LMSR market to the book (issue #219): the maker that prices it changes, nothing that holds
 * money does. Positions, balances, the share counts, the collateral, `b` and the fee pot stay as they are; the book is
 * anchored at the market's position (`lib/book-migration.ts`, `lib/book-anchor.ts`), so that the maker's account holds
 * what the book needs there. From then on the market takes limit orders, and its maker may step back where people's
 * orders give the depth (the fade).
 *
 * Under the market's lock, so no order is priced by one maker and written for the other. Refused for a market that has
 * ended, is past its due date (it waits to resolve), has a passing submission (it resolves YES next) or whose price is
 * past the book's ends; a market already on the book answers so and changes nothing, so it can be asked again.
 *
 * The way back (book to LMSR) is not offered: between two level boundaries the book holds a little more than the
 * LMSR's `C(q)` (the chord lies above the curve), and the money check holds an LMSR market's pool to `C(q)` within the
 * rounding of its orders, so a market moved back would need a rule for that difference first.
 *
 * The record is the event log (`market.maker_changed`, under the admin and the market) and a log line with what moved;
 * `market_admin_events` would need a migration for a new action (its check constraint), which this does without.
 */

/** One market's move, or why it was not made. */
export type MigrationResult =
  | { marketId: string; status: 'migrated'; plan: BookMigration }
  | { marketId: string; status: 'skipped'; code: string; message: string }
  | { marketId: string; status: 'failed'; message: string };

/** What the admin reads before moving a market: it, its numbers now and what the move would do. Writes nothing. */
export interface MigrationCandidate {
  marketId: string;
  slug: string;
  problemSlug: string;
  problemTitle: string;
  dueAt: Date;
  maker: string;
  b: number;
  collateralMicro: bigint;
  /** The YES and NO shares people hold. */
  sharesMicro: [bigint, bigint];
  /** Whether it can move now; else why not. */
  eligible: boolean;
  code: string | null;
  reason: string | null;
  /** The move, when it can be made. */
  plan: BookMigration | null;
}

/** The most markets one batch takes: each is its own transaction, one after the other. */
export const MAX_BATCH = 500;

/** Why this market cannot move now (an `EngineError`), or nothing. The market is read under its lock by the caller. */
async function refusal(ex: Executor, market: schema.Market, now: Date): Promise<EngineError | null> {
  if (market.maker === BOOK_TYPE) return new EngineError('invalid_market', 'it is already a book');
  if (market.status === 'resolved') return new EngineError('market_already_resolved', 'it is already resolved');
  if (market.status !== 'open') return new EngineError('market_not_open', `it is ${market.status}`);
  // The book takes over from a maker without levels (the LMSR); one that has levels is a book of its own kind.
  if (!isMakerType(market.maker) || getMaker(market.maker).levels) {
    return new EngineError('invalid_market', `only an LMSR market moves to the book, this one is "${market.maker}"`);
  }
  if (now.getTime() >= market.dueAt.getTime()) {
    return new EngineError('market_closed', 'it is past its due date and waits to resolve');
  }
  try {
    await requireUndecided(ex, market);
  } catch (err) {
    if (err instanceof EngineError)
      return new EngineError(err.code, 'a submission for it has passed: it resolves next');
    throw err;
  }
  return null;
}

/** The share counts (YES, NO) and what the maker's account holds for its pool: its balance less the pot and any escrow. */
async function stateOf(ex: Executor, market: schema.Market): Promise<{ shares: [bigint, bigint]; poolMicro: bigint }> {
  const rows = await ex
    .select({ sharesMicro: outcomes.sharesMicro })
    .from(outcomes)
    .where(eq(outcomes.marketId, market.id))
    .orderBy(asc(outcomes.ordinal));
  if (rows.length !== 2) throw new EngineError('invalid_market', `market ${market.id} has ${rows.length} outcomes`);
  const [maker] = await ex
    .select({ balanceMicro: accounts.balanceMicro })
    .from(accounts)
    .where(eq(accounts.id, market.makerAccountId));
  const [escrow] = await ex
    .select({ total: sql<string>`coalesce(sum(${restingOrders.escrowMicro}), 0)` })
    .from(restingOrders)
    .where(and(eq(restingOrders.marketId, market.id), eq(restingOrders.status, 'open')));
  return {
    shares: [rows[0].sharesMicro, rows[1].sharesMicro],
    poolMicro: maker.balanceMicro - market.feePotMicro - BigInt(escrow?.total ?? 0),
  };
}

/** The move as `planBookMigration` makes it; a book that cannot take the market over is an `invalid_market`. */
function plan(market: schema.Market, state: { shares: [bigint, bigint]; poolMicro: bigint }): BookMigration {
  try {
    return planBookMigration(market.b, state.shares, state.poolMicro);
  } catch (err) {
    if (err instanceof RangeError)
      throw new EngineError('invalid_market', `the book cannot take it over: ${err.message}`);
    throw err;
  }
}

/**
 * Moves one market to the book, in one transaction under its lock. `already_book` when it is one (nothing changes);
 * an `EngineError` when it cannot move.
 */
export async function migrateMarketToBook(
  marketId: string,
  adminId: string,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<{ status: 'migrated'; plan: BookMigration } | { status: 'already_book' }> {
  const done = await database.transaction(async (tx) => {
    const market = await lockMarket(tx, marketId);
    if (market.maker === BOOK_TYPE) return { status: 'already_book' as const };
    const refused = await refusal(tx, market, now);
    if (refused) throw refused;
    const move = plan(market, await stateOf(tx, market));
    await tx.update(markets).set({ maker: BOOK_TYPE, makerParams: move.params }).where(eq(markets.id, market.id));
    // The book may snap the price to its grid: the stored reference price is read again from the book (#219).
    await storeReference(tx, market.id);
    return { status: 'migrated' as const, plan: move };
  });
  if (done.status === 'migrated') {
    events.log('market.maker_changed', { accountId: adminId, marketId });
    console.info(
      JSON.stringify({
        level: 'info',
        msg: 'market moved to the book',
        marketId,
        by: adminId,
        params: done.plan.params,
        price: done.plan.price,
        snap: done.plan.snap,
      }),
    );
  }
  return done;
}

/**
 * Moves many markets, each in its own transaction, one after the other: a market that cannot move is skipped with
 * why, and the others go on; no lock is held for longer than one market. Each id once, in the order given.
 */
export async function migrateMarketsToBook(
  marketIds: readonly string[],
  adminId: string,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<MigrationResult[]> {
  const results: MigrationResult[] = [];
  for (const marketId of [...new Set(marketIds)]) {
    try {
      // Each market through the market runner (#363): a turn in its queue, then the move under its lock as ever.
      const done = await runForMarket(marketId, migrateMarketToBook, marketId, adminId, database, now);
      results.push(
        done.status === 'migrated'
          ? { marketId, status: 'migrated', plan: done.plan }
          : { marketId, status: 'skipped', code: 'already_book', message: 'it is already a book' },
      );
    } catch (err) {
      if (err instanceof EngineError)
        results.push({ marketId, status: 'skipped', code: err.code, message: err.message });
      else results.push({ marketId, status: 'failed', message: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

/**
 * The open LMSR markets an admin may move, or the markets named (in any state), with what a move would do now.
 * Read without a lock: the move itself checks again under it.
 */
export async function migrationCandidates(
  marketIds: readonly string[] | null,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<MigrationCandidate[]> {
  if (marketIds && marketIds.length === 0) return [];
  const rows = await database
    .select({ market: markets, problemSlug: problems.slug, problemTitle: problems.title })
    .from(markets)
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(
      marketIds ? inArray(markets.id, [...marketIds]) : and(eq(markets.status, 'open'), ne(markets.maker, BOOK_TYPE)),
    )
    .orderBy(asc(markets.dueAt), asc(markets.id));
  const out: MigrationCandidate[] = [];
  for (const { market, problemSlug, problemTitle } of rows) {
    const state = await stateOf(database, market);
    let refused = await refusal(database, market, now);
    let move: BookMigration | null = null;
    if (!refused) {
      try {
        move = plan(market, state);
      } catch (err) {
        if (!(err instanceof EngineError)) throw err;
        refused = err;
      }
    }
    out.push({
      marketId: market.id,
      slug: market.slug,
      problemSlug,
      problemTitle,
      dueAt: market.dueAt,
      maker: market.maker,
      b: market.b,
      collateralMicro: market.collateralMicro,
      sharesMicro: state.shares,
      eligible: refused === null,
      code: refused ? (market.maker === BOOK_TYPE ? 'already_book' : refused.code) : null,
      reason: refused?.message ?? null,
      plan: move,
    });
  }
  return out;
}
