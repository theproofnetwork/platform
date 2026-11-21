import { and, eq, ne } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { challenges, markets, submissions, verifiers, type Submission } from '@/db/schema';
import type { SubmissionLocator } from '@/lib/locators';
import { ApiError } from './api/errors';
import { EngineError } from './errors';
import * as events from './events';
import type { Db } from './ledger';
import { InvalidJobError, jobOf, parseJob } from './verification/job';

/**
 * Submit a proof: a submission locator for a market's (challenge, verifier)
 * pair (F-005, "Submitting"). The runner's job for it must match the runner's
 * published job schema, or nothing is queued (F-005-AC8). Then it waits in
 * verification's queue (`verification/service.ts`).
 *
 * The same locators again return the existing submission instead of a second
 * one: a stored `passed` or `rejected` verdict is reused without a new run, a
 * queued or running one is not run twice. After `couldnt_finish` it queues a
 * new one (F-005-AC2). Only submissions made by a market's due date count
 * for it.
 */
export async function createSubmission(
  input: { marketId: string; accountId: string; locator: SubmissionLocator; now?: Date },
  database: Db = getDb(),
): Promise<{ submission: Submission; created: boolean }> {
  const [market] = await database.select().from(markets).where(eq(markets.id, input.marketId));
  if (!market) throw new EngineError('not_found', `no market ${input.marketId}`);
  const { git, module } = input.locator;
  const [pair] = await database
    .select({ challenge: challenges, verifier: verifiers })
    .from(challenges)
    .innerJoin(verifiers, eq(verifiers.id, market.verifierId))
    .where(eq(challenges.id, market.challengeId));
  try {
    parseJob(jobOf({ ...git, module }, pair.challenge, pair.verifier));
  } catch (err) {
    if (err instanceof InvalidJobError) throw new ApiError(422, 'invalid_job', err.message);
    throw err;
  }

  const live = async () => {
    const [row] = await database
      .select()
      .from(submissions)
      .where(
        and(
          eq(submissions.challengeId, market.challengeId),
          eq(submissions.verifierId, market.verifierId),
          eq(submissions.repoUrl, git.repoUrl),
          eq(submissions.commit, git.commit),
          eq(submissions.module, module),
          ne(submissions.status, 'couldnt_finish'),
        ),
      );
    return row;
  };

  // Reuse comes first: a stored verdict is an answer even once the market is closed.
  const existing = await live();
  if (existing) return { submission: existing, created: false };
  if (market.status !== 'open') throw new EngineError('market_not_open', `market ${market.id} is ${market.status}`);
  if ((input.now ?? new Date()).getTime() >= market.dueAt.getTime()) {
    throw new EngineError('market_closed', `market ${market.id} is past its due date`);
  }
  try {
    const [submission] = await database
      .insert(submissions)
      .values({
        challengeId: market.challengeId,
        verifierId: market.verifierId,
        accountId: input.accountId,
        repoUrl: git.repoUrl,
        commit: git.commit,
        sha256: git.sha256,
        module,
      })
      .returning();
    events.log('submission.created', { accountId: input.accountId, marketId: market.id });
    return { submission, created: true };
  } catch (err) {
    const raced = isUniqueViolation(err) ? await live() : undefined;
    if (raced) return { submission: raced, created: false };
    throw err;
  }
}
