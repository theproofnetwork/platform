import { and, asc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { markets, submissions, type Submission } from '@/db/schema';
import { resolve } from '../engine';
import * as events from '../events';
import type { Db } from '../ledger';

/**
 * Turns verdicts into market outcomes (F-005, "Outcome"; specs/platform.md):
 *
 *   - YES as soon as a submission made by its due date passes;
 *   - NO once the due date has passed and every submission made by then has a
 *     verdict, none of them `passed`. A `stalled` submission has no verdict
 *     yet, so it holds the market open until operators act.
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
        gte(markets.dueAt, submission.createdAt),
      ),
    );
  for (const m of open) await resolve(m.id, 'yes', submission.id, database);
}

/**
 * Resolve every open market whose due date has passed and whose outcome is
 * now certain. Idempotent; the web Worker calls it every minute, and every verdict calls it for its own pair.
 * Returns the ids of the markets it resolved.
 */
export async function settleDue(
  pair: { challengeId: string; verifierId: string } | null = null,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<string[]> {
  const due = await database
    .select()
    .from(markets)
    .where(
      and(
        eq(markets.status, 'open'),
        lte(markets.dueAt, now),
        pair ? eq(markets.challengeId, pair.challengeId) : undefined,
        pair ? eq(markets.verifierId, pair.verifierId) : undefined,
      ),
    )
    .orderBy(asc(markets.dueAt));

  const resolved: string[] = [];
  for (const market of due) {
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
    if (passed) {
      if (await resolve(market.id, 'yes', passed.id, database)) resolved.push(market.id);
      continue;
    }
    const [pending] = await database
      .select({ n: sql<number>`count(*)::int` })
      .from(submissions)
      .where(and(counted, inArray(submissions.status, ['snapshotting', 'queued', 'verifying', 'stalled'])));
    if (pending.n > 0) continue;
    if (await resolve(market.id, 'no', null, database)) resolved.push(market.id);
  }
  return resolved;
}

/** The permanent URL of a verdict's evidence (F-005-AC6). */
export function evidenceUrl(submissionId: string): string {
  const origin = (process.env.BETTER_AUTH_URL ?? '').replace(/\/+$/, '');
  return `${origin}/api/v1/submissions/${submissionId}/evidence`;
}
