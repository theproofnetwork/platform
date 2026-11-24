import { and, eq, ne } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { challenges, markets, submissions, verifiers, type Submission } from '@/db/schema';
import { checkValues, parametersOf } from '@/lib/contract/parameters';
import { SubmissionLocator } from '@/lib/locators';
import { ApiError } from './api/errors';
import { requireQuota } from './compute/quota';
import { runSubmission } from './compute/submission';
import { EngineError } from './errors';
import * as events from './events';
import type { Db } from './ledger';
import { snapshot } from './snapshots';
import { InvalidJobError, jobOf, parseJob } from './verification/job';

/**
 * Submit a proof: a submission locator for a market's (challenge, verifier)
 * pair (F-005, "Submitting"). The repository is snapshotted now (`snapshots/`),
 * so a run never depends on it still existing (F-005-AC9), and a repository
 * that can't be copied is refused now, with a reason. The runner's job for it
 * must match the runner's published job schema, or nothing is queued
 * (F-005-AC8). Then it waits in verification's queue (`verification/service.ts`).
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
  // What counts against the due date is when it was submitted, not when the snapshot was done.
  const now = input.now ?? new Date();
  // Checked here too, not only by the API: nothing reaches git unchecked.
  const parsed = SubmissionLocator.safeParse(input.locator);
  if (!parsed.success) {
    throw new ApiError(
      422,
      'invalid_job',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  const { git } = parsed.data;
  const [pair] = await database
    .select({ challenge: challenges, verifier: verifiers })
    .from(challenges)
    .innerJoin(verifiers, eq(verifiers.id, market.verifierId))
    .where(eq(challenges.id, market.challengeId));
  const checked = checkValues(parametersOf(pair.verifier).submission.fields, parsed.data.params);
  if ('problem' in checked) throw new ApiError(422, 'invalid_job', `params.${checked.problem}`);
  const params = checked.values;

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
          eq(submissions.params, params),
          ne(submissions.status, 'couldnt_finish'),
        ),
      );
    return row;
  };

  // Reuse comes first: a stored verdict is an answer even once the market is closed.
  const existing = await live();
  if (existing) return { submission: existing, created: false };
  if (market.status !== 'open') throw new EngineError('market_not_open', `market ${market.id} is ${market.status}`);
  if (now.getTime() >= market.dueAt.getTime()) {
    throw new EngineError('market_closed', `market ${market.id} is past its due date`);
  }
  if (pair.challenge.repoUrl && !pair.challenge.bundleSha256) {
    throw new ApiError(422, 'invalid_job', 'this challenge has no snapshot, so no run can judge it');
  }

  if (pair.verifier.manifest) await requireQuota(input.accountId, pair.verifier.manifest, database);

  const taken = await snapshot(git, undefined, input.accountId);
  const row = { ...taken.snapshot, params };
  try {
    if (!pair.verifier.manifest) parseJob(jobOf(row, pair.challenge, pair.verifier));
  } catch (err) {
    if (err instanceof InvalidJobError) throw new ApiError(422, 'invalid_job', err.message);
    throw err;
  }
  try {
    const submission = await database.transaction(async (tx) => {
      const [made] = await tx
        .insert(submissions)
        .values({
          challengeId: market.challengeId,
          verifierId: market.verifierId,
          accountId: input.accountId,
          repoUrl: git.repoUrl,
          commit: git.commit,
          sha256: taken.snapshot.sha256,
          bundleSha256: taken.snapshot.bundleSha256,
          params,
          createdAt: now,
        })
        .returning();
      if (pair.verifier.manifest) await runSubmission(tx, made, pair.challenge, pair.verifier.manifest);
      return made;
    });
    events.log('submission.created', { accountId: input.accountId, marketId: market.id });
    return { submission, created: true };
  } catch (err) {
    const raced = isUniqueViolation(err) ? await live() : undefined;
    if (raced) return { submission: raced, created: false };
    throw err;
  }
}
