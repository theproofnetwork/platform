import { and, count, eq, gte, like, lte, or } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { challenges, markets, submissions, verifiers, type Submission, type Verifier } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import { ApiError } from './api/errors';
import { requireReady } from './challenges';
import { imagesOf, wantImages } from './compute/images';
import { runSubmission, subjectOf } from './compute/submission';
import { wakeMachines } from './compute/wake';
import { uploadedExport } from './exports';
import type { Db } from './ledger';
import type { Alarms } from './verification/alarms';
import { afterVerdict } from './verification/outcome';

/**
 * What operators do about work the platform can't finish alone (issue #109).
 * A `stalled` submission
 * holds every market it counts for open, past its due date: an admin retries
 * it or gives up on it. All of it is admin-only API.
 */

async function stalledOr409(id: string, database: Db): Promise<Submission> {
  const [row] = await database.select().from(submissions).where(eq(submissions.id, id));
  if (!row) throw new ApiError(404, 'not_found', 'no such submission');
  if (row.status !== 'stalled') throw new ApiError(409, 'not_stalled', `the submission is ${row.status}, not stalled`);
  return row;
}

/**
 * Runs a stalled submission again: it goes back to `queued` with a new run,
 * paid by its author as the first was. Only while it still counts for an
 * unresolved market (it counts as made by that market's due date, `countsAt`:
 * a resubmission after a `couldnt_finish` keeps the first one's time), only once it
 * was copied, and only while its verifier can run.
 */
export async function retrySubmission(id: string, database: Db = getDb()): Promise<Submission> {
  const stalled = await stalledOr409(id, database);
  // An uploaded export (issue #33) has nothing to copy: its file is in the store, if it is still kept.
  if (!stalled.bundleSha256 && stalled.exportBytes === null) {
    throw new ApiError(409, 'not_copied', 'its repository was never copied, so there is nothing to run; give up on it');
  }
  // The store deletes uploads after a few days: a run of one that is gone could only stall again.
  const upload =
    stalled.exportBytes === null
      ? null
      : await uploadedExport(stalled.accountId, stalled.sha256, database, new Date(), 409);
  const [counted] = await database
    .select({ id: markets.id })
    .from(markets)
    .where(
      and(
        eq(markets.challengeId, stalled.challengeId),
        eq(markets.verifierId, stalled.verifierId),
        eq(markets.status, 'open'),
        gte(markets.dueAt, stalled.countsAt),
      ),
    )
    .limit(1);
  if (!counted) {
    throw new ApiError(409, 'market_not_open', 'no unresolved market counts for this submission any more');
  }
  const [pair] = await database
    .select({ challenge: challenges, verifier: verifiers })
    .from(challenges)
    .innerJoin(verifiers, eq(verifiers.id, stalled.verifierId))
    .where(eq(challenges.id, stalled.challengeId));
  await requireReady(pair.verifier, database, 'submissions');

  let row: Submission;
  try {
    row = await database.transaction(async (tx) => {
      const [queued] = await tx
        .update(submissions)
        .set({ status: 'queued', stalledReason: null })
        .where(and(eq(submissions.id, id), eq(submissions.status, 'stalled')))
        .returning();
      if (!queued) throw new ApiError(409, 'not_stalled', 'the submission is no longer stalled');
      // One run per subject: the next attempt is a run of its own.
      const [made] = await tx
        .select({ n: count() })
        .from(runs)
        .where(or(eq(runs.subject, subjectOf(id)), like(runs.subject, `${subjectOf(id)}:%`)));
      await runSubmission(tx, queued, pair.challenge, pair.verifier.manifest, {
        attempt: made.n,
        legacyUpload: upload?.legacy,
      });
      return queued;
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ApiError(409, 'locator_conflict', 'its author submitted the same again, and that one is still live');
    }
    throw err;
  }
  wakeMachines();
  return row;
}

/**
 * Gives up on a stalled submission: it ends `couldnt_finish`, reason
 * `abandoned`, and the markets it held settle without it.
 */
export async function abandonSubmission(
  id: string,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<Submission> {
  await stalledOr409(id, database);
  const [row] = await database
    .update(submissions)
    .set({
      status: 'couldnt_finish',
      reason: 'abandoned',
      message: 'It could not be checked on our side, and an operator gave up on it.',
      decidedAt: now,
    })
    .where(and(eq(submissions.id, id), eq(submissions.status, 'stalled')))
    .returning();
  if (!row) throw new ApiError(409, 'not_stalled', 'the submission is no longer stalled');
  await afterVerdict(row, database);
  return row;
}

/** Asks for copies of a verifier's images again: those that failed are queued, without registering it again. */
export async function retryImages(verifier: Verifier, database: Db = getDb()): Promise<void> {
  await wantImages(database, imagesOf(verifier.manifest));
  wakeMachines();
}

/** A market held open by a stalled submission is reported in the minute its due date passes, then once a day. */
const HELD_REMIND_MS = 86_400_000;

/**
 * Raises `market_held` for every open market past its due date that a stalled
 * submission made by then holds (issue #109). The web Worker calls it every
 * minute. Returns the ids of the markets it reported.
 */
export async function warnOfHeld(database: Db, alarms: Alarms, now: Date = new Date()): Promise<string[]> {
  const held = await database
    .select({ marketId: markets.id, dueAt: markets.dueAt, submissionId: submissions.id })
    .from(markets)
    .innerJoin(
      submissions,
      and(
        eq(submissions.challengeId, markets.challengeId),
        eq(submissions.verifierId, markets.verifierId),
        lte(submissions.countsAt, markets.dueAt),
        eq(submissions.status, 'stalled'),
      ),
    )
    .where(and(eq(markets.status, 'open'), lte(markets.dueAt, now)));
  const byMarket = new Map<string, { dueAt: Date; stalled: string[] }>();
  for (const h of held) {
    const m = byMarket.get(h.marketId) ?? { dueAt: h.dueAt, stalled: [] };
    m.stalled.push(h.submissionId);
    byMarket.set(h.marketId, m);
  }
  const told: string[] = [];
  for (const [marketId, { dueAt, stalled }] of byMarket) {
    if ((now.getTime() - dueAt.getTime()) % HELD_REMIND_MS >= 60_000) continue;
    const message =
      `Market ${marketId} is past its due date and held open by stalled submission ${stalled.join(', ')}. ` +
      'Retry or give up on it: POST /api/v1/submissions/{id}/retry or /give-up.';
    await alarms.raise({ kind: 'market_held', marketId, submissionId: stalled[0], message }).catch(() => {});
    told.push(marketId);
  }
  return told;
}
