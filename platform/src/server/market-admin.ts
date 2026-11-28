import { getDb } from '@/db';
import type { Market } from '@/db/schema';
import { pauseMarket, resumeMarket, voidMarket, type Voided } from './engine';
import type { Db } from './ledger';
import { releaseHeld } from './submissions';
import { settleMarket } from './verification/outcome';

/**
 * An admin's remedies for a broken market (issue #16, after the pen-test's
 * PF-04): pause and resume it, or void it. The engine moves the market state
 * and the money (`engine.ts`); this goes on with what waited for it. Only
 * admins get here (`api/handlers.ts`).
 */

export async function pause(marketId: string, adminId: string, reason: string, database: Db = getDb()) {
  return pauseMarket(marketId, adminId, reason, database);
}

/**
 * Resumes a paused market, then starts the runs of the submissions it held
 * and settles it if its verdicts so far decide it. What fails after the
 * resume is done again by the minute's cron (`finishSnapshots`, `settleDue`).
 */
export async function resume(marketId: string, adminId: string, reason: string, database: Db = getDb()) {
  const market = await resumeMarket(marketId, adminId, reason, database);
  await afterwards(market, database, async () => {
    await settleMarket(market.id, database);
  });
  return market;
}

/** Voids a market, then ends the held submissions that only it, or other voided markets, could use. */
export async function voidIt(
  marketId: string,
  adminId: string,
  reason: string,
  database: Db = getDb(),
): Promise<Voided> {
  const voided = await voidMarket(marketId, adminId, reason, database);
  await afterwards(voided.market, database);
  return voided;
}

async function afterwards(market: Market, database: Db, then?: () => Promise<void>): Promise<void> {
  try {
    await releaseHeld({ challengeId: market.challengeId, verifierId: market.verifierId }, database);
    await then?.();
  } catch (err) {
    console.error(
      JSON.stringify({ level: 'error', msg: 'after a pause or void', marketId: market.id, error: String(err) }),
    );
  }
}
