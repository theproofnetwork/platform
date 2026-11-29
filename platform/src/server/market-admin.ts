import { and, eq, isNotNull, isNull, lte, or } from 'drizzle-orm';
import { getDb } from '@/db';
import { challenges, markets, verifiers, type Market } from '@/db/schema';
import {
  blockPauseReason,
  pauseMarket,
  previewVoid,
  resumeMarket,
  voidMarket,
  type PauseCause,
  type Voided,
} from './engine';
import { EngineError } from './errors';
import type { Db } from './ledger';
import { endVoidedRuns, releaseHeld } from './submissions';
import type { Alarms } from './verification/alarms';
import { settleOne } from './verification/outcome';

/**
 * An admin's remedies for a broken market (issue #16, after the pen-test's
 * PF-04): pause and resume it, or void it, and block a verifier or a
 * challenge, which pauses all of its markets. The engine moves the market
 * state and the money (`engine.ts`); this goes on with what waited for it.
 * Only admins get here (`api/handlers.ts`).
 */

export async function pause(marketId: string, adminId: string, reason: string, database: Db = getDb()) {
  return pauseMarket(marketId, adminId, reason, database);
}

/**
 * Resumes a paused market and, in the same transaction, settles it if its
 * verdicts so far decide it: a market with a counted pass is never open for
 * trading (M1ngXU's review of #132). Then starts the runs of the
 * submissions it held; if that fails, the minute's cron does it
 * (`finishSnapshots`), as it settles a market with a pass (`settleDue`).
 */
export async function resume(
  marketId: string,
  adminId: string,
  reason: string,
  database: Db = getDb(),
  onlyIf?: PauseCause,
): Promise<Market | null> {
  const market = await resumeMarket(marketId, adminId, reason, database, {
    onlyIf,
    settle: (tx, resumed) => settleOne(resumed, tx),
  });
  if (market) await afterwards(market, database);
  return market;
}

/**
 * Voids a market, then ends the submissions that only voided markets can use:
 * held ones without a run, and those whose run had started, whose verdict is
 * then ignored (`endVoidedRuns`).
 */
export async function voidIt(
  marketId: string,
  adminId: string,
  reason: string,
  database: Db = getDb(),
  maxShortfallMicro = 0n,
): Promise<Voided> {
  const voided = await voidMarket(marketId, adminId, reason, database, maxShortfallMicro);
  await afterwards(voided.market, database, async () => {
    await endVoidedRuns({ challengeId: voided.market.challengeId, verifierId: voided.market.verifierId }, database);
  });
  return voided;
}

export { previewVoid };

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

// ---------------------------------------------------------------------------
// blocks (real-yfprojects's decision on #132)
// ---------------------------------------------------------------------------

type Blockable = { kind: 'verifier'; id: string } | { kind: 'challenge'; id: string };

/**
 * Blocks a verifier or a challenge (`reason`), or unblocks it (`null`), and
 * pauses or resumes its open markets accordingly. A block pauses every open
 * market of it that isn't paused already; unblocking resumes only those its
 * block paused, and keeps paused those whose other half (challenge or
 * verifier) is still blocked. Returns the markets it paused or resumed.
 */
export async function setBlock(
  what: Blockable,
  reason: string | null,
  adminId: string,
  database: Db = getDb(),
): Promise<string[]> {
  if (what.kind === 'verifier') {
    await database.update(verifiers).set({ blockedReason: reason }).where(eq(verifiers.id, what.id));
  } else {
    await database.update(challenges).set({ blockedReason: reason }).where(eq(challenges.id, what.id));
  }
  const column = what.kind === 'verifier' ? markets.verifierId : markets.challengeId;
  const open = await database
    .select()
    .from(markets)
    .where(and(eq(column, what.id), eq(markets.status, 'open')));
  const changed: string[] = [];
  for (const market of open) {
    try {
      if (reason !== null) {
        // Paused already (seen under its lock: `market_paused`), it stays so for what paused it.
        await pauseMarket(market.id, adminId, blockPauseReason(what.kind, reason), database, what.kind);
        changed.push(market.id);
        continue;
      }
      if (market.pausedFor !== what.kind) continue;
      // Stays paused, for the other block, if its challenge or verifier is still blocked (`resumeMarket`).
      const resumed = await resume(market.id, adminId, `Its ${what.kind} was unblocked`, database, what.kind);
      if (resumed) changed.push(market.id);
    } catch (err) {
      // It ended or changed meanwhile: nothing to do for it.
      if (!(err instanceof EngineError)) throw err;
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// a pause that lasts (M1ngXU's review of #132)
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;

/**
 * Raises an alarm for each market paused for more than a day, once a day:
 * a pause that nobody ends keeps its traders' money and its provers waiting.
 * The web Worker calls it every minute; when it last raised one is stored
 * (`markets.pause_alarmed_at`, M1ngXU's review of #132), so a missed minute
 * doesn't skip a day, and two crons at once raise it once. Returns the
 * markets it raised one for.
 */
export async function alarmLongPauses(database: Db, alarms: Alarms, now: Date = new Date()): Promise<string[]> {
  const dayAgo = new Date(now.getTime() - DAY_MS);
  // Claimed before it is raised: an alarm lost on the way is lost, not raised twice.
  const long = await database
    .update(markets)
    .set({ pauseAlarmedAt: now })
    .where(
      and(
        eq(markets.status, 'open'),
        isNotNull(markets.pausedAt),
        lte(markets.pausedAt, dayAgo),
        or(isNull(markets.pauseAlarmedAt), lte(markets.pauseAlarmedAt, dayAgo)),
      ),
    )
    .returning();
  const raised: string[] = [];
  for (const m of long) {
    const days = Math.floor((now.getTime() - m.pausedAt!.getTime()) / DAY_MS);
    const message = `Market ${m.slug} has been paused for ${days} day${days === 1 ? '' : 's'}: ${m.pauseReason}`;
    await alarms.raise({ kind: 'market_paused_long', marketId: m.id, message }).catch(() => {});
    raised.push(m.id);
  }
  return raised;
}
