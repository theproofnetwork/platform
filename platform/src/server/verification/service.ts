import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { challenges, submissions, verificationEvidence, verifiers, type Submission } from '@/db/schema';
import type { Job } from '@/lib/locators';
import type { CurrentRun, RunResult, RunView } from '@/lib/runner';
import type { Db } from '../ledger';
import type { Alarms } from './alarms';
import type { Budget } from './budget';
import { jobOf } from './job';
import { afterVerdict, settleDue } from './outcome';
import { RunnerRefusedError, RunnerUnavailableError, type RunnerClient } from './runner-client';

/**
 * Verification (F-005): turns submitted proofs into verdicts. It decides when
 * and how often a submission is run, pays for it and keeps the evidence; the
 * runner (F-003) only runs. The worker (`worker.ts`) repeats one tick:
 *
 *   - poll: look at the runs at the runner and act on the ones that ended;
 *   - dispatch: send queued submissions, oldest first, while the monthly
 *     budget covers the most a run can cost.
 *
 * State lives on the `submissions` row, written before every request to the
 * runner, so a restart repeats exactly what was in flight (`recover`).
 * Exactly one worker runs at a time (`main.ts` holds an advisory lock).
 *
 * Submitting, the job-schema check and reuse of verdicts are in
 * `../submissions.ts`: a submission only reaches this queue once it is valid
 * and new.
 */

export interface VerificationDeps {
  db: Db;
  runner: RunnerClient;
  budget: Budget;
  alarms: Alarms;
  /** Retries after `infrastructure_error` (F-005: "up to 3 times"). */
  maxRetries?: number;
  now?: () => Date;
}

export interface TickReport {
  /** Runs that ended and were acted on. */
  ended: number;
  /** Runs sent to the runner. */
  sent: number;
  /** Markets resolved because their due date passed (`settleDue`). */
  settled: number;
}

/** A queued or verifying submission with its job. */
interface Entry {
  row: Submission;
  job: Job;
}

type Outcome = { verdict: RunResult['verdict']; reason: string; message: string };

export class Verification {
  private readonly db: Db;
  private readonly runner: RunnerClient;
  private readonly budget: Budget;
  private readonly alarms: Alarms;
  private readonly maxRetries: number;
  private readonly now: () => Date;

  constructor(deps: VerificationDeps) {
    this.db = deps.db;
    this.runner = deps.runner;
    this.budget = deps.budget;
    this.alarms = deps.alarms;
    this.maxRetries = deps.maxRetries ?? 3;
    this.now = deps.now ?? (() => new Date());
  }

  /** One round: act on ended runs first (that frees budget), then send. */
  async tick(): Promise<TickReport> {
    const ended = await this.poll();
    const sent = await this.dispatch();
    // A market nobody proved in time resolves NO without any verdict to trigger it, so every tick looks.
    const settled = (await settleDue(null, this.db, this.now())).length;
    return { ended, sent, settled };
  }

  /**
   * Sends queued submissions in order of submission (F-005-AC1). Stops at the
   * first one the budget can't cover, so a later one never jumps ahead and
   * the rest wait in the queue (F-005-AC3); also stops when the runner can't
   * be reached.
   */
  async dispatch(): Promise<number> {
    const queued = await this.list('queued');
    if (queued.length === 0) return 0;
    let maxCostCents: number;
    try {
      maxCostCents = (await this.runner.limits()).maxCostCents;
    } catch (error) {
      if (error instanceof RunnerUnavailableError) return 0;
      if (error instanceof RunnerRefusedError) {
        await this.alarms.raise({ kind: 'runner_refused', message: error.message });
        return 0;
      }
      throw error;
    }

    let sent = 0;
    for (const entry of queued) {
      const reservation = await this.budget.tryReserve(maxCostCents);
      if (!reservation) break;
      const attempt = entry.row.attempts + 1;
      const currentRun: CurrentRun = { attempt, idempotencyKey: `${entry.row.id}:${attempt}`, reservation };
      // Stored before the request, so a restart sends the same key again (F-005-AC7).
      await this.save(entry, { status: 'verifying', attempts: attempt, currentRun });
      try {
        await this.send(entry);
        sent++;
      } catch (error) {
        if (error instanceof RunnerUnavailableError) {
          // Back to how it was. The next dispatch sends the same attempt and key,
          // so a run that reached the runner anyway is picked up, not started twice.
          await this.budget.settle(reservation, 0);
          await this.save(entry, { status: 'queued', attempts: attempt - 1, currentRun: null });
          break;
        }
        if (!(error instanceof RunnerRefusedError)) throw error;
        await this.budget.settle(reservation, 0);
        await this.stall(entry, 'runner_refused', error.message);
      }
    }
    return sent;
  }

  /** Looks at every run at the runner and acts on the ones that ended. */
  async poll(): Promise<number> {
    let ended = 0;
    for (const entry of await this.list('verifying')) {
      const current = entry.row.currentRun;
      if (!current) {
        await this.save(entry, { status: 'queued' });
        continue;
      }
      let run: RunView;
      try {
        run = current.runId ? await this.runner.getRun(current.runId) : await this.send(entry);
      } catch (error) {
        if (error instanceof RunnerUnavailableError) continue;
        if (!(error instanceof RunnerRefusedError)) throw error;
        // Whether it ran is unknown: the reservation stays spent.
        await this.stall(entry, 'runner_refused', error.message);
        continue;
      }
      if (run.status === 'waiting' || run.status === 'running') continue;

      ended++;
      const reserved = current.reservation.cents;
      if (run.status === 'infrastructure_error' || !run.result) {
        // A failed run reports what it cost so far; without that, the whole reservation stays charged.
        await this.budget.settle(current.reservation, Math.min(run.error?.costCents ?? reserved, reserved));
        const why =
          run.error?.message ??
          (run.status === 'infrastructure_error'
            ? 'the runner reported infrastructure_error'
            : 'the runner finished without a result');
        await this.onInfrastructureFailure(entry, why);
        continue;
      }
      await this.budget.settle(current.reservation, Math.min(run.result.costCents, reserved));
      await this.afterRun(entry, run.result);
    }
    return ended;
  }

  /**
   * After a restart: sends every run that was in flight again, with the same
   * idempotency key, so a run that is still going is picked up instead of
   * started and paid for twice. Not a failure on our side (F-005-AC7).
   */
  async recover(): Promise<number> {
    const interrupted = await this.list('verifying');
    for (const entry of interrupted) {
      if (!entry.row.currentRun) {
        await this.save(entry, { status: 'queued' });
        continue;
      }
      try {
        await this.send(entry);
      } catch (error) {
        if (error instanceof RunnerUnavailableError) continue; // poll() sends it once the runner is back
        if (!(error instanceof RunnerRefusedError)) throw error;
        await this.stall(entry, 'runner_refused', error.message);
      }
    }
    return interrupted.length;
  }

  /** Sends the current run (again) under its idempotency key and remembers the run's id. */
  private async send(entry: Entry): Promise<RunView> {
    const current = entry.row.currentRun;
    if (!current) throw new Error(`submission ${entry.row.id} has no current run`);
    const run = await this.runner.startRun(entry.job, current.idempotencyKey);
    if (current.runId !== run.id) await this.save(entry, { currentRun: { ...current, runId: run.id } });
    return run;
  }

  private async afterRun(entry: Entry, result: RunResult): Promise<void> {
    const first = entry.row.firstRun;
    if (first) {
      // The confirming second run (F-005-AC5).
      if (result.machineId === first.machineId) {
        await this.onInfrastructureFailure(entry, `the second run used the first run's machine ${first.machineId}`);
        return;
      }
      if (result.verdict === 'passed') {
        await this.decide(entry, { verdict: 'passed', reason: result.reason, message: result.message }, [
          first,
          result,
        ]);
        return;
      }
      await this.alarms.raise({
        kind: 'runs_disagree',
        submissionId: entry.row.id,
        message: `the first run passed on ${first.machineId}; the second, on ${result.machineId}, ended ${result.verdict} (${result.reason})`,
      });
      await this.decide(
        entry,
        { verdict: 'couldnt_finish', reason: 'runs_disagree', message: 'Two runs on different machines disagreed.' },
        [first, result],
      );
      return;
    }
    if (result.verdict === 'passed') {
      // Back into the queue at its original place, for the second run.
      await this.save(entry, { status: 'queued', currentRun: null, firstRun: result });
      return;
    }
    // `rejected` and `couldnt_finish` are final after one run.
    await this.decide(entry, { verdict: result.verdict, reason: result.reason, message: result.message }, [result]);
  }

  /** Retried up to maxRetries times; no verdict is reported meanwhile (F-005-AC4). */
  private async onInfrastructureFailure(entry: Entry, message: string): Promise<void> {
    const infraFailures = entry.row.infraFailures + 1;
    if (infraFailures > this.maxRetries) {
      await this.save(entry, { infraFailures });
      await this.stall(entry, 'retries_exhausted', `${infraFailures} failures on our side, the last: ${message}`);
      return;
    }
    await this.save(entry, { status: 'queued', infraFailures, currentRun: null });
  }

  private async stall(entry: Entry, kind: 'retries_exhausted' | 'runner_refused', message: string): Promise<void> {
    await this.save(entry, { status: 'stalled', stalledReason: kind, currentRun: null });
    await this.alarms.raise({ kind, submissionId: entry.row.id, message });
  }

  /** The verdict, its evidence (F-005-AC6), then the markets it decides. */
  private async decide(entry: Entry, outcome: Outcome, runs: RunResult[]): Promise<void> {
    const decidedAt = this.now();
    const decided = await this.db.transaction(async (tx) => {
      await tx.insert(verificationEvidence).values({ submissionId: entry.row.id, ...outcome, runs, decidedAt });
      const [row] = await tx
        .update(submissions)
        .set({
          status: outcome.verdict,
          reason: outcome.reason,
          message: outcome.message.slice(0, 20_000),
          evidenceUrl: evidenceUrl(entry.row.id),
          decidedAt,
          currentRun: null,
          firstRun: null,
        })
        .where(eq(submissions.id, entry.row.id))
        .returning();
      return row;
    });
    entry.row = decided;
    await afterVerdict(decided, this.db);
  }

  /** Queued or verifying submissions with their jobs, in order of submission. */
  private async list(status: 'queued' | 'verifying'): Promise<Entry[]> {
    const rows = await this.db
      .select({ row: submissions, challenge: challenges, verifier: verifiers })
      .from(submissions)
      .innerJoin(challenges, eq(challenges.id, submissions.challengeId))
      .innerJoin(verifiers, eq(verifiers.id, submissions.verifierId))
      // Verifiers with a manifest run through the compute queue instead.
      .where(and(eq(submissions.status, status), isNull(verifiers.manifest)))
      .orderBy(asc(submissions.createdAt), asc(submissions.id));
    return rows.map((r) => ({ row: r.row, job: jobOf(r.row, r.challenge, r.verifier) }));
  }

  private async save(
    entry: Entry,
    patch: Partial<
      Pick<Submission, 'status' | 'attempts' | 'infraFailures' | 'currentRun' | 'firstRun' | 'stalledReason'>
    >,
  ): Promise<void> {
    const [row] = await this.db
      .update(submissions)
      .set(patch)
      .where(and(eq(submissions.id, entry.row.id), inArray(submissions.status, ['queued', 'verifying'])))
      .returning();
    if (!row) throw new Error(`submission ${entry.row.id} changed under the worker`);
    entry.row = row;
  }
}

/** The permanent URL of a verdict's evidence (F-005-AC6). */
export function evidenceUrl(submissionId: string): string {
  const origin = (process.env.BETTER_AUTH_URL ?? '').replace(/\/+$/, '');
  return `${origin}/api/v1/submissions/${submissionId}/evidence`;
}
