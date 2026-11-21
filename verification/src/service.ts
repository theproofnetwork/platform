/**
 * Verification (F-005): turns submitted proofs into verdicts. The service
 * decides when and how often a submission is run, pays for it and keeps the
 * evidence; the runner (F-003) only runs. Two steps, repeated by the worker:
 *
 * - dispatch: sends queued submissions to the runner, oldest first, as long
 *   as the monthly budget covers the most a run can cost.
 * - poll: looks at runs in progress and acts on the ones that ended.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Alarms } from './alarms.ts';
import type { Budget } from './budget.ts';
import type { EvidenceStore } from './evidence.ts';
import { parseJob, type Job } from './job.ts';
import { RunnerRefusedError, RunnerUnavailableError, type RunnerClient, type RunResult, type RunView } from './runner-client.ts';
import type { FinalResult, SubmissionRecord, SubmissionStatus, SubmissionStore } from './store.ts';

export interface DecidedSubmission {
  id: string;
  job: Job;
  /** Compared with the market's due date: a pass submitted before it resolves the market (F-005, "Outcome"). */
  submittedAt: number;
  result: FinalResult;
}

export interface ServiceDeps {
  runner: RunnerClient;
  store: SubmissionStore;
  budget: Budget;
  evidence: EvidenceStore;
  alarms: Alarms;
  /** Called once per verdict, e.g. to resolve the market. */
  onDecided?: (decided: DecidedSubmission) => void | Promise<void>;
  now?: () => number;
  newId?: () => string;
}

export interface ServiceConfig {
  /** Retries after `infrastructure_error` (F-005: "up to 3 times"). */
  maxRetries: number;
}

export const DEFAULT_CONFIG: ServiceConfig = { maxRetries: 3 };

export interface SubmissionView {
  id: string;
  status: SubmissionStatus;
  result?: FinalResult;
  reusedFrom?: string;
  stalledReason?: string;
}

export interface TickReport {
  /** Runs that ended and were acted on. */
  ended: number;
  /** Runs sent to the runner. */
  sent: number;
}

type Deps = Required<Omit<ServiceDeps, 'onDecided'>> & Pick<ServiceDeps, 'onDecided'>;

export class VerificationService {
  private readonly deps: Deps;
  private readonly config: ServiceConfig;

  constructor(deps: ServiceDeps, config: Partial<ServiceConfig> = {}) {
    this.deps = { now: Date.now, newId: randomUUID, ...deps };
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Validates a submission against the runner's job schema (F-005-AC8: throws
   * InvalidJobError, nothing is queued) and queues it. The same locators
   * reuse an earlier `passed` or `rejected` verdict (F-005-AC2).
   */
  async submit(input: unknown): Promise<SubmissionView> {
    const job = parseJob(input);
    const key = jobKey(job);
    const record: SubmissionRecord = {
      id: this.deps.newId(),
      job,
      key,
      submittedAt: this.deps.now(),
      status: 'queued',
      attempts: 0,
      infraFailures: 0,
    };
    const earlier = await this.deps.store.findReusable(key);
    if (earlier?.result) {
      record.status = 'done';
      record.result = earlier.result;
      record.reusedFrom = earlier.id;
    }
    await this.deps.store.add(record);
    return view(record);
  }

  async get(id: string): Promise<SubmissionView | undefined> {
    const record = await this.deps.store.get(id);
    return record && view(record);
  }

  /** One round of the worker: act on ended runs first (that frees budget), then send. */
  async tick(): Promise<TickReport> {
    const ended = await this.poll();
    const sent = await this.dispatch();
    return { ended, sent };
  }

  /**
   * Sends queued submissions, oldest first (F-005-AC1). Stops at the first
   * one the budget can't cover, so a later submission never jumps ahead
   * (F-005-AC3), and when the runner can't be reached.
   */
  async dispatch(): Promise<number> {
    const queued = await this.deps.store.listByStatus('queued');
    if (queued.length === 0) return 0;
    let maxCostCents: number;
    try {
      maxCostCents = (await this.deps.runner.limits()).maxCostCents;
    } catch (error) {
      if (error instanceof RunnerUnavailableError) return 0;
      if (error instanceof RunnerRefusedError) {
        await this.deps.alarms.raise({ kind: 'runner_refused', message: error.message });
        return 0;
      }
      throw error;
    }

    let sent = 0;
    for (const record of queued) {
      const reservation = await this.deps.budget.tryReserve(maxCostCents);
      if (!reservation) break;
      const attempt = record.attempts + 1;
      record.attempts = attempt;
      record.status = 'running';
      record.currentRun = { attempt, idempotencyKey: `${record.id}:${attempt}`, reservation };
      // Stored before the request, so a restart sends the same key again (F-005-AC7).
      await this.deps.store.update(record);
      try {
        await this.send(record);
        sent++;
      } catch (error) {
        if (error instanceof RunnerUnavailableError) {
          // Undo; the next dispatch sends the same attempt and key again, so a run
          // that reached the runner anyway is picked up, not started twice.
          await this.deps.budget.settle(reservation, 0);
          record.attempts = attempt - 1;
          record.status = 'queued';
          delete record.currentRun;
          await this.deps.store.update(record);
          break;
        }
        if (!(error instanceof RunnerRefusedError)) throw error;
        await this.deps.budget.settle(reservation, 0);
        await this.stall(record, 'runner_refused', error.message);
      }
    }
    return sent;
  }

  /** Looks at every run in progress and acts on the ones that ended. */
  async poll(): Promise<number> {
    let ended = 0;
    for (const record of await this.deps.store.listByStatus('running')) {
      const current = record.currentRun;
      if (!current) {
        record.status = 'queued';
        await this.deps.store.update(record);
        continue;
      }
      let run: RunView;
      try {
        run = current.runId ? await this.deps.runner.getRun(current.runId) : await this.send(record);
      } catch (error) {
        if (error instanceof RunnerUnavailableError) continue;
        if (!(error instanceof RunnerRefusedError)) throw error;
        await this.deps.budget.settle(current.reservation, current.reservation.cents);
        await this.stall(record, 'runner_refused', error.message);
        continue;
      }
      if (run.status === 'waiting' || run.status === 'running') continue;

      ended++;
      if (run.status === 'infrastructure_error' || !run.result) {
        // A failed run reports what it cost so far; without that, the whole reservation stays charged.
        const cost = run.error?.costCents ?? current.reservation.cents;
        await this.deps.budget.settle(current.reservation, Math.min(cost, current.reservation.cents));
        const why = run.error?.message ?? (run.status === 'infrastructure_error' ? 'the runner reported infrastructure_error' : 'the runner finished without a result');
        await this.onInfrastructureFailure(record, why);
        continue;
      }
      await this.deps.budget.settle(current.reservation, Math.min(run.result.costCents, current.reservation.cents));
      delete record.currentRun;
      await this.afterRun(record, run.result);
    }
    return ended;
  }

  /**
   * After a restart: sends every run that was in progress again, with the
   * same idempotency key, so a run that is still going is picked up instead
   * of started and paid for twice. Not a failure on our side (F-005-AC7).
   */
  async recover(): Promise<number> {
    const interrupted = await this.deps.store.listByStatus('running');
    for (const record of interrupted) {
      if (!record.currentRun) {
        record.status = 'queued';
        await this.deps.store.update(record);
        continue;
      }
      try {
        await this.send(record);
      } catch (error) {
        if (error instanceof RunnerUnavailableError) continue; // poll() sends it once the runner is back
        if (!(error instanceof RunnerRefusedError)) throw error;
        await this.deps.budget.settle(record.currentRun.reservation, record.currentRun.reservation.cents);
        await this.stall(record, 'runner_refused', error.message);
      }
    }
    return interrupted.length;
  }

  /** Sends the current run (again) under its idempotency key and remembers the run's id. */
  private async send(record: SubmissionRecord): Promise<RunView> {
    const current = record.currentRun;
    if (!current) throw new Error(`submission ${record.id} has no current run`);
    const run = await this.deps.runner.startRun(record.job, current.idempotencyKey);
    current.runId = run.id;
    await this.deps.store.update(record);
    return run;
  }

  private async afterRun(record: SubmissionRecord, result: RunResult): Promise<void> {
    const first = record.firstRun;
    if (first) {
      // The confirming second run (F-005-AC5).
      if (result.machineId === first.machineId) {
        await this.onInfrastructureFailure(record, `the second run used the first run's machine ${first.machineId}`);
        return;
      }
      if (result.verdict === 'passed') {
        await this.decide(record, { verdict: 'passed', reason: result.reason, message: result.message }, [first, result]);
        return;
      }
      await this.deps.alarms.raise({
        kind: 'runs_disagree',
        submissionId: record.id,
        message: `first run passed on ${first.machineId}, second run on ${result.machineId} ended ${result.verdict} (${result.reason})`,
      });
      await this.decide(record, { verdict: 'couldnt_finish', reason: 'runs_disagree', message: 'Two runs on different machines disagreed.' }, [first, result]);
      return;
    }
    if (result.verdict === 'passed') {
      // Back into the queue at its original place, for the second run.
      record.firstRun = result;
      record.status = 'queued';
      await this.deps.store.update(record);
      return;
    }
    // `rejected` and `couldnt_finish` are final after one run.
    await this.decide(record, { verdict: result.verdict, reason: result.reason, message: result.message }, [result]);
  }

  /** Retried up to maxRetries times; no verdict is reported meanwhile (F-005-AC4). */
  private async onInfrastructureFailure(record: SubmissionRecord, message: string): Promise<void> {
    record.infraFailures += 1;
    delete record.currentRun;
    if (record.infraFailures > this.config.maxRetries) {
      await this.stall(record, 'retries_exhausted', `${record.infraFailures} failures on our side, the last: ${message}`);
      return;
    }
    record.status = 'queued';
    await this.deps.store.update(record);
  }

  private async stall(record: SubmissionRecord, kind: 'retries_exhausted' | 'runner_refused', message: string): Promise<void> {
    record.status = 'stalled';
    record.stalledReason = kind;
    delete record.currentRun;
    await this.deps.store.update(record);
    await this.deps.alarms.raise({ kind, submissionId: record.id, message });
  }

  private async decide(record: SubmissionRecord, outcome: Pick<FinalResult, 'verdict' | 'reason' | 'message'>, runs: RunResult[]): Promise<void> {
    const decidedAt = new Date(this.deps.now()).toISOString();
    const evidenceUrl = await this.deps.evidence.publish({ submissionId: record.id, job: record.job, ...outcome, runs, decidedAt });
    record.status = 'done';
    record.result = { ...outcome, evidenceUrl, decidedAt };
    delete record.firstRun;
    delete record.currentRun;
    await this.deps.store.update(record);
    await this.deps.onDecided?.({ id: record.id, job: record.job, submittedAt: record.submittedAt, result: record.result });
  }
}

function view(record: SubmissionRecord): SubmissionView {
  const v: SubmissionView = { id: record.id, status: record.status };
  if (record.result) v.result = record.result;
  if (record.reusedFrom) v.reusedFrom = record.reusedFrom;
  if (record.stalledReason) v.stalledReason = record.stalledReason;
  return v;
}

/** Identifies "the same locators" (F-005-AC2): sha256 of the job's canonical JSON. */
export function jobKey(job: Job): string {
  return createHash('sha256').update(canonicalJson(job)).digest('hex');
}

/** JSON with sorted keys, so equal jobs give equal strings. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
