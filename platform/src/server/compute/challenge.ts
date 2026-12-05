import { and, desc, eq, isNull, like } from 'drizzle-orm';
import { challenges, type Challenge, type Verifier } from '@/db/schema';
import { runs, type Run, type RunPayload } from '@/db/verify-schema';
import { CHECK_CHALLENGE, StatementPreview, type Manifest } from '@/lib/contract';
import { ApiError } from '../api/errors';
import type { Db, Executor } from '../ledger';
import { snapshotKey } from '../snapshots/key';
import { reusedArchives } from './archive';
import { evidenceKey } from './evidence';
import { reportsOf, startRun } from './queue';
import { requireQuota, reserveSlice } from './quota';
import { wakeMachines } from './wake';

/**
 * A verifier with the entry point `check_challenge` looks at a challenge once,
 * before the first market on it: a challenge that can't be judged fails before
 * anyone trades on it. What it makes of the challenge is fixed from then on,
 * and every submission is judged with it. Whoever creates the market pays.
 */

/** After a check without a verdict, asking again checks again. */
const FAILED_FOR_MS = 60_000;

export type CheckedInputs = RunPayload['inputs'];

/**
 * Where the verifier's check of a challenge stands: `none` needs none (or no
 * check has been asked for, or the last ended without a verdict long enough
 * ago to ask again), `passed` and `running` are what they say, and an error
 * is why it can't have a market now.
 */
export type CheckState = { state: 'none' | 'passed' | 'running' | 'unasked' } | { state: 'failed'; error: ApiError };

export async function checkState(
  challenge: Challenge,
  verifier: Verifier,
  database: Executor,
  now: Date = new Date(),
  /** Pending markets wait for no retry: any failure is final for them. */
  final = false,
): Promise<CheckState & { count: number }> {
  if (!verifier.manifest.entrypoints[CHECK_CHALLENGE]) return { state: 'none', count: 0 };
  const checks = await checksOf(challenge.id, verifier.id, database);
  const count = checks.length;
  const last = checks[0] as Run | undefined;
  if (last?.status === 'running') return { state: 'running', count };
  const firstPassed = checks.filter(passed).at(-1);
  if (firstPassed) {
    const preview = verifier.manifest.presentation?.challenge?.statement?.source;
    if (preview?.kind === 'checkOutput' && challenge.statement === null) {
      const [step, name] = preview.ref.split('.');
      const reports = await reportsOf(database, firstPassed.id);
      const output = reports.find((r) => r.step === step)?.outputs.find((o) => o.name === name);
      const result = StatementPreview.safeParse(output?.value);
      await database
        .update(challenges)
        .set({
          statement: result.success ? result.data.text : '',
          statementLocation: result.success && challenge.repoUrl ? (result.data.location ?? null) : null,
        })
        .where(and(eq(challenges.id, challenge.id), isNull(challenges.statement)));
    }
    return { state: 'passed', count };
  }
  const recent = final || (last?.endedAt && now.getTime() - last.endedAt.getTime() < FAILED_FOR_MS);
  if (last && recent && last.status === 'stalled') {
    return { state: 'failed', error: notChecked('too many failures on our side'), count };
  }
  if (last && recent && last.result?.outcome === 'ran') {
    const { verdict, reason } = last.result;
    const message = (last.result.message || reason).slice(0, 1000);
    // Only what the verifier says about the challenge itself is the challenge's fault.
    if (verdict !== 'rejected' && reason !== 'challenge_invalid') {
      return { state: 'failed', error: notChecked(message), count };
    }
    const error = new ApiError(422, 'challenge_invalid', `the verifier can't use this challenge: ${message}`);
    return { state: 'failed', error, count };
  }
  if (last && final && last.status === 'done') {
    const error = new ApiError(402, 'quota_exhausted', 'the verification quota ran out before the check ended');
    return { state: 'failed', error, count };
  }
  return { state: 'unasked', count };
}

/** Throws unless the verifier found the challenge fit, and starts looking if nobody has asked yet. */
export async function requireChecked(
  challenge: Challenge,
  verifier: Verifier,
  accountId: string,
  database: Db,
  now: Date = new Date(),
): Promise<void> {
  const manifest = verifier.manifest;
  const check = await checkState(challenge, verifier, database, now);
  if (check.state === 'none' || check.state === 'passed') return;
  if (check.state === 'running') throw beingChecked();
  if (check.state === 'failed') throw check.error;
  if (challenge.repoUrl && !challenge.bundleSha256) {
    throw new ApiError(422, 'invalid_job', 'this challenge has no snapshot');
  }
  await requireQuota(accountId, manifest, database, CHECK_CHALLENGE);
  const run = {
    accountId,
    // Two at once start the same one.
    subject: `${prefix(challenge.id, verifier.id)}${check.count}`,
    entrypoint: CHECK_CHALLENGE,
    payload: {
      manifest,
      params: { challenge: describeChallenge(challenge) },
      inputs: challengeInput(challenge),
      resources: {},
      reuses: await reusedArchives(database, verifier.id),
    },
  };
  await database.transaction(async (tx) => {
    await reserveSlice(tx, accountId, manifest, CHECK_CHALLENGE, now);
    await startRun(tx, run, now);
  });
  wakeMachines();
  throw beingChecked();
}

/** What steps read about a challenge in `job.json`. */
export function describeChallenge({ commit, sha256, params }: Challenge) {
  return commit ? { commit, sha256, params } : { params };
}

export function challengeInput({ bundleSha256, sha256 }: Challenge): RunPayload['inputs'] {
  if (!bundleSha256) return {};
  return { challenge: { key: snapshotKey(bundleSha256), sha256: bundleSha256, tree: sha256 ?? undefined } };
}

function notChecked(why: string): ApiError {
  return new ApiError(503, 'challenge_not_checked', `the challenge could not be checked, try again later: ${why}`);
}

function beingChecked(): ApiError {
  return new ApiError(503, 'challenge_being_checked', 'the challenge is being checked; try again in a few minutes');
}

/** What the check made of the challenge, as inputs of `verify`. */
export async function checkedInputs(
  tx: Executor,
  challengeId: string,
  verifierId: string,
  manifest: Manifest,
): Promise<CheckedInputs> {
  const entry = manifest.entrypoints[CHECK_CHALLENGE];
  if (!entry) return {};
  // The first that passed: later ones change nothing.
  const run = (await checksOf(challengeId, verifierId, tx)).filter(passed).at(-1);
  if (!run) throw new ApiError(422, 'invalid_job', 'the verifier has not checked this challenge');
  const reports = await reportsOf(tx, run.id);
  return Object.fromEntries(
    Object.entries(entry.results).map(([name, ref]) => {
      const [step, output] = ref.split('.');
      const made = reports.find((r) => r.step === step)?.outputs.find((o) => o.name === output);
      if (!made) throw new Error(`run ${run.id} passed without ${ref}`);
      return [name, { key: evidenceKey(run.id, ref, made.sha256), sha256: made.sha256 }];
    }),
  );
}

function prefix(challengeId: string, verifierId: string): string {
  return `challenge:${challengeId}:${verifierId}:`;
}

/** The challenge and verifier a check's run subject names, or `null` for another run. */
export function checkOf(subject: string): { challengeId: string; verifierId: string } | null {
  const m = /^challenge:([0-9a-f-]{36}):([0-9a-f-]{36}):[0-9]+$/.exec(subject);
  return m ? { challengeId: m[1], verifierId: m[2] } : null;
}

/** The newest first. */
async function checksOf(challengeId: string, verifierId: string, tx: Executor): Promise<Run[]> {
  return tx
    .select()
    .from(runs)
    .where(like(runs.subject, `${prefix(challengeId, verifierId)}%`))
    .orderBy(desc(runs.createdAt));
}

function passed(run: Run): boolean {
  return run.result?.outcome === 'ran' && run.result.verdict === 'passed';
}
