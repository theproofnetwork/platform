import { and, asc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { markets, submissions, type Market, type Submission } from '@/db/schema';
import { resolve } from '../engine';
import * as events from '../events';
import type { Db } from '../ledger';
import type { Alarms } from './alarms';

/**
 * Turns verdicts into market outcomes (F-005, "Outcome"; specs/platform.md):
 *
 *   - YES as soon as a submission made by its due date passes;
 *   - NO once the due date has passed and every submission made by then has a
 *     verdict, none of them `passed`. A `stalled` submission has no verdict
 *     yet, so it holds the market open until operators act.
 *
 * Neither while an admin has paused the market (issue #16): the verdict is
 * stored, and `settleMarket` applies it when the market is resumed.
 */

/** After a verdict: resolve what it decides. Idempotent. */
export async function afterVerdict(submission: Submission, database: Db = getDb()): Promise<void> {
  events.log('submission.decided', { accountId: submission.accountId });
  if (submission.status === 'passed') await resolvePassed(submission, database);
  await settleDue({ challengeId: submission.challengeId, verifierId: submission.verifierId }, database);
}

/** A pass resolves YES every open market on its pair whose due date it was made by. */
async function resolvePassed(submission: Submission, database: Db): Promise<void> {
  const open = await database
    .select({ id: markets.id })
    .from(markets)
    .where(
      and(
        eq(markets.challengeId, submission.challengeId),
        eq(markets.verifierId, submission.verifierId),
        eq(markets.status, 'open'),
        isNull(markets.pausedAt),
        gte(markets.dueAt, submission.createdAt),
      ),
    );
  for (const m of open) await resolve(m.id, 'yes', submission.id, database);
}

/** A market that keeps failing to settle is reported once an hour, not with every minute's try (issue #87). */
const REMIND_MS = 3_600_000;

/**
 * Resolve every open market whose due date has passed and whose outcome is
 * now certain. Idempotent; the web Worker calls it every minute, and every verdict calls it for its own pair.
 * Each market is settled on its own: one that fails is logged (and, with `alarms`, reported) and tried
 * again next time, and the others go on (issue #87).
 * Returns the ids of the markets it resolved.
 */
export async function settleDue(
  pair: { challengeId: string; verifierId: string } | null = null,
  database: Db = getDb(),
  now: Date = new Date(),
  alarms?: Alarms,
): Promise<string[]> {
  const due = await database
    .select()
    .from(markets)
    .where(
      and(
        eq(markets.status, 'open'),
        isNull(markets.pausedAt),
        lte(markets.dueAt, now),
        pair ? eq(markets.challengeId, pair.challengeId) : undefined,
        pair ? eq(markets.verifierId, pair.verifierId) : undefined,
      ),
    )
    .orderBy(asc(markets.dueAt));

  const resolved: string[] = [];
  for (const market of due) {
    try {
      if (await settleOne(market, database, now)) resolved.push(market.id);
    } catch (err) {
      console.error(
        JSON.stringify({ level: 'error', msg: 'market not settled', marketId: market.id, error: String(err) }),
      );
      // The first minute after its due date, and each hour after that.
      if (alarms && (now.getTime() - market.dueAt.getTime()) % REMIND_MS < 60_000) {
        const message = `Market ${market.id} is past its due date and could not be settled: ${String(err)}`;
        await alarms.raise({ kind: 'settle_failed', marketId: market.id, message }).catch(() => {});
      }
    }
  }
  return resolved;
}

/**
 * Resolves one market if its outcome is certain now, as the verdicts so far would have: YES on a passing
 * submission made by its due date, NO once that date has passed with none left to decide. For a market
 * that was resumed (issue #16), which waited for both. Returns whether it resolved.
 */
export async function settleMarket(marketId: string, database: Db = getDb(), now: Date = new Date()): Promise<boolean> {
  const [market] = await database.select().from(markets).where(eq(markets.id, marketId));
  if (!market || market.status !== 'open' || market.pausedAt) return false;
  return settleOne(market, database, now);
}

/** Resolves one market if its outcome is certain. Returns whether it did. */
async function settleOne(market: Market, database: Db, now: Date): Promise<boolean> {
  const counted = and(
    eq(submissions.challengeId, market.challengeId),
    eq(submissions.verifierId, market.verifierId),
    lte(submissions.createdAt, market.dueAt),
  );
  const [passed] = await database
    .select()
    .from(submissions)
    .where(and(counted, eq(submissions.status, 'passed')))
    .orderBy(asc(submissions.createdAt))
    .limit(1);
  if (passed) return resolve(market.id, 'yes', passed.id, database);
  if (now.getTime() < market.dueAt.getTime()) return false;
  const [pending] = await database
    .select({ n: sql<number>`count(*)::int` })
    .from(submissions)
    .where(and(counted, inArray(submissions.status, ['snapshotting', 'queued', 'verifying', 'stalled'])));
  if (pending.n > 0) return false;
  return resolve(market.id, 'no', null, database);
}

/** The permanent URL of a verdict's evidence (F-005-AC6). */
export function evidenceUrl(submissionId: string): string {
  const origin = (process.env.BETTER_AUTH_URL ?? '').replace(/\/+$/, '');
  return `${origin}/api/v1/submissions/${submissionId}/evidence`;
}
