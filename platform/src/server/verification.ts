import { and, asc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { challenges, markets, submissions, verifiers, type Submission } from '@/db/schema';
import type { Job, Verdict } from '@/lib/locators';
import { ApiError } from './api/errors';
import { resolve } from './engine';
import * as events from './events';
import type { Db } from './ledger';

/**
 * The platform's side of verification (F-003). The verification service is an
 * API client holding an `admin` token (ai-notes/architecture.md,
 * "Verification service"): it claims queued submissions, runs them through the
 * runner, and reports each verdict with its evidence URL. Nothing here knows
 * about Lean or machines.
 *
 * This module also decides **when a market resolves** (specs/platform.md):
 *
 *   - YES as soon as a submission made by its due date passes;
 *   - NO once the due date has passed and every submission made by then has a
 *     verdict, none of them `passed`.
 */

export interface ClaimedJob {
  submission: Submission;
  job: Job;
}

/** Claim the oldest queued submission, or `null`. `SKIP LOCKED` lets several services claim at once. */
export async function claimNext(database: Db = getDb()): Promise<ClaimedJob | null> {
  return database.transaction(async (tx) => {
    const [row] = await tx
      .select({ submission: submissions, challenge: challenges, verifier: verifiers })
      .from(submissions)
      .innerJoin(challenges, eq(challenges.id, submissions.challengeId))
      .innerJoin(verifiers, eq(verifiers.id, submissions.verifierId))
      .where(eq(submissions.status, 'queued'))
      .orderBy(asc(submissions.createdAt), asc(submissions.id))
      .limit(1)
      .for('update', { of: submissions, skipLocked: true });
    if (!row) return null;
    const [submission] = await tx
      .update(submissions)
      .set({ status: 'verifying', claimedAt: new Date() })
      .where(eq(submissions.id, row.submission.id))
      .returning();
    return { submission, job: jobOf(submission, row.challenge, row.verifier) };
  });
}

/** The runner's `Job` for a submission: exactly `runner/src/contract.ts`'s shape. */
export function jobOf(
  s: Submission,
  c: typeof challenges.$inferSelect,
  v: typeof verifiers.$inferSelect,
): Job {
  return {
    challenge: { git: { repoUrl: c.repoUrl, commit: c.commit, sha256: c.sha256 }, module: c.module, theorem: c.theorem },
    submission: { git: { repoUrl: s.repoUrl, commit: s.commit, sha256: s.sha256 }, module: s.module },
    verifier: { git: { repoUrl: v.repoUrl, commit: v.commit, sha256: v.sha256 }, image: v.image },
  };
}

export interface VerdictReport {
  verdict: Verdict;
  reason: string;
  message: string;
  evidenceUrl: string;
}

/**
 * Record a verdict, then resolve what it decides. **Idempotent:** the same
 * verdict again changes nothing; a different verdict for a decided submission
 * is a 409, because a verdict is final.
 */
export async function reportVerdict(
  submissionId: string,
  report: VerdictReport,
  database: Db = getDb(),
): Promise<Submission> {
  const submission = await database.transaction(async (tx) => {
    const [current] = await tx.select().from(submissions).where(eq(submissions.id, submissionId)).for('update');
    if (!current) throw new ApiError(404, 'not_found', `no submission ${submissionId}`);
    if (current.status !== 'queued' && current.status !== 'verifying') {
      if (current.status === report.verdict) return current;
      throw new ApiError(409, 'submission_decided', `submission ${submissionId} is already ${current.status}`);
    }
    const [updated] = await tx
      .update(submissions)
      .set({
        status: report.verdict,
        reason: report.reason,
        message: report.message.slice(0, 20_000),
        evidenceUrl: report.evidenceUrl,
        decidedAt: new Date(),
      })
      .where(eq(submissions.id, submissionId))
      .returning();
    return updated;
  });

  if (submission.decidedAt && submission.status !== 'queued') {
    events.log('submission.decided', { accountId: submission.accountId });
  }
  if (submission.status === 'passed') await resolvePassed(submission, database);
  await settleDue({ challengeId: submission.challengeId, verifierId: submission.verifierId }, database);
  return submission;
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
 * now certain. Idempotent; the ops job calls it on a schedule through
 * `POST /api/v1/admin/settle`, and every verdict calls it for its own pair.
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
      .where(and(counted, inArray(submissions.status, ['queued', 'verifying'])));
    if (pending.n > 0) continue;
    if (await resolve(market.id, 'no', null, database)) resolved.push(market.id);
  }
  return resolved;
}
