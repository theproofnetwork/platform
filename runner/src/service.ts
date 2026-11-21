/**
 * The verification service (F-003): takes submissions, runs them in order of
 * submission within the monthly budget, retries failures on our side, needs
 * two agreeing runs for a pass, and publishes evidence for every verdict.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Alarms } from './alarms.ts';
import type { MonthlyBudget } from './budget.ts';
import { Job, MACHINE, RUNNER_REASONS } from './contract.ts';
import { rerunScript } from './docker-commands.ts';
import type { EvidenceRecord, EvidenceStore } from './evidence.ts';
import { findTampered, SourceUnavailableError, type ContentHasher } from './locators.ts';
import { InfrastructureError, type MachineProvider } from './machines.ts';
import { runOnce, type RunResult } from './run-once.ts';
import type { FinalResult, SubmissionRecord, SubmissionStatus, SubmissionStore } from './store.ts';

export interface ServiceDeps {
  provider: MachineProvider;
  hasher: ContentHasher;
  store: SubmissionStore;
  budget: MonthlyBudget;
  evidence: EvidenceStore;
  alarms: Alarms;
  now?: () => number;
  newId?: () => string;
}

export interface ServiceConfig {
  /** Retries after failures on our side (F-003: "up to 3 times"). */
  maxRetries: number;
  timeLimitMs: number;
  /**
   * Allows a provider without VM isolation. Only for development with trusted
   * test verifiers; untrusted submissions need their own kernel per run.
   */
  allowUnisolated: boolean;
}

export const DEFAULT_CONFIG: ServiceConfig = {
  maxRetries: 3,
  timeLimitMs: MACHINE.timeLimitMs,
  allowUnisolated: false,
};

export interface SubmissionView {
  id: string;
  status: SubmissionStatus;
  result?: FinalResult;
  tamperedLocator?: string;
  reusedFrom?: string;
}

export class VerificationService {
  private readonly deps: Required<ServiceDeps>;
  private readonly config: ServiceConfig;
  private readonly busyMachines = new Set<string>();

  constructor(deps: ServiceDeps, config: Partial<ServiceConfig> = {}) {
    this.deps = { now: Date.now, newId: randomUUID, ...deps };
    this.config = { ...DEFAULT_CONFIG, ...config };
    if (deps.provider.isolation !== 'vm' && !this.config.allowUnisolated) {
      throw new Error(`provider "${deps.provider.name}" doesn't isolate runs in their own VM; it may only be used with allowUnisolated for trusted test verifiers`);
    }
  }

  /** Validates and records a submission. Same locators reuse a stored pass or rejection (F-003-AC8). */
  async submit(input: unknown): Promise<SubmissionView> {
    const job = Job.parse(input);
    const key = jobKey(job);
    const record: SubmissionRecord = {
      id: this.deps.newId(),
      job,
      key,
      submittedAt: this.deps.now(),
      status: 'queued',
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

  /**
   * Runs queued submissions one after another, oldest first, until the queue
   * is empty or the budget can't cover the next run (F-003-AC10). Returns the
   * number of runs started.
   */
  async processQueue(): Promise<number> {
    let runs = 0;
    for (;;) {
      const [next] = await this.deps.store.queued();
      if (!next) return runs;
      const outcome = await this.step(next);
      if (outcome === 'blocked') return runs;
      if (outcome === 'ran') runs++;
    }
  }

  /** Destroys machines that a failed destroy left behind (F-003-AC11). */
  async sweep(): Promise<string[]> {
    const leftover = (await this.deps.provider.listMachines()).filter((id) => !this.busyMachines.has(id));
    for (const machineId of leftover) {
      await this.deps.provider.destroy(machineId);
      await this.deps.alarms.raise({ kind: 'machine_left_over', machineId, message: `machine ${machineId} was left over and has been destroyed` });
    }
    return leftover;
  }

  private async step(record: SubmissionRecord): Promise<'ran' | 'blocked' | 'settled'> {
    // The tamper check runs once, before the first run (F-003-AC9).
    if (!record.firstRun && record.infraFailures === 0) {
      try {
        const tampered = await findTampered(record.job, this.deps.hasher);
        if (tampered) {
          record.status = 'tampered';
          record.tamperedLocator = tampered;
          await this.deps.store.update(record);
          return 'settled';
        }
      } catch (error) {
        if (!(error instanceof SourceUnavailableError)) throw error;
        await this.decide(record, { verdict: 'couldnt_finish', reason: 'source_unavailable', message: error.message }, []);
        return 'settled';
      }
    }

    const reservation = this.deps.budget.tryReserve(this.deps.provider.maxCost(this.config.timeLimitMs));
    if (!reservation) return 'blocked';

    record.status = 'running';
    await this.deps.store.update(record);
    const started = this.deps.now();
    let run: RunResult;
    try {
      run = await runOnce(record.job, this.deps.provider, {
        now: this.deps.now,
        timeLimitMs: this.config.timeLimitMs,
        onDestroyFailed: (machineId) => {
          void this.deps.alarms.raise({ kind: 'machine_left_over', machineId, submissionId: record.id, message: `machine ${machineId} could not be destroyed` });
        },
      });
    } catch (error) {
      this.deps.budget.settle(reservation, this.deps.provider.cost(this.deps.now() - started));
      if (!(error instanceof InfrastructureError)) throw error;
      await this.onInfrastructureFailure(record, error);
      return 'ran';
    }
    this.deps.budget.settle(reservation, this.deps.provider.cost(run.durationMs));

    if (record.firstRun) {
      // The confirming second run (F-003-AC6).
      const first = record.firstRun;
      if (run.verdict === 'passed') {
        await this.decide(record, { verdict: 'passed', reason: run.reason, message: run.message }, [first, run]);
      } else {
        await this.deps.alarms.raise({
          kind: 'runs_disagree',
          submissionId: record.id,
          message: `first run passed on ${first.machineId}, second run on ${run.machineId} ended ${run.verdict} (${run.reason})`,
        });
        await this.decide(record, { verdict: 'couldnt_finish', reason: RUNNER_REASONS.runsDisagree, message: 'Two runs on different machines disagreed.' }, [first, run]);
      }
    } else if (run.verdict === 'passed') {
      record.firstRun = run;
      record.status = 'queued';
      await this.deps.store.update(record);
    } else {
      await this.decide(record, { verdict: run.verdict, reason: run.reason, message: run.message }, [run]);
    }
    return 'ran';
  }

  private async onInfrastructureFailure(record: SubmissionRecord, error: InfrastructureError): Promise<void> {
    record.infraFailures += 1;
    if (record.infraFailures > this.config.maxRetries) {
      record.status = 'stalled';
      await this.deps.store.update(record);
      await this.deps.alarms.raise({
        kind: 'retries_exhausted',
        submissionId: record.id,
        message: `${record.infraFailures} failures on our side, the last: ${error.message}`,
      });
      return;
    }
    // Back into the queue at its original position; no verdict is reported (F-003-AC5).
    record.status = 'queued';
    await this.deps.store.update(record);
  }

  private async decide(record: SubmissionRecord, outcome: Pick<FinalResult, 'verdict' | 'reason' | 'message'>, runs: RunResult[]): Promise<void> {
    const decidedAt = new Date(this.deps.now()).toISOString();
    const evidence: EvidenceRecord = {
      submissionId: record.id,
      job: record.job,
      ...outcome,
      runs: runs.map(({ machineId, verdict, reason, hashes, versions, logs, durationMs }) => ({ machineId, verdict, reason, hashes, versions, logs, durationMs })),
      rerun: rerunScript(record.job),
      decidedAt,
    };
    const evidenceUrl = await this.deps.evidence.publish(evidence);
    record.status = 'done';
    record.result = { ...outcome, evidenceUrl, decidedAt };
    delete record.firstRun;
    await this.deps.store.update(record);
  }
}

function view(record: SubmissionRecord): SubmissionView {
  const v: SubmissionView = { id: record.id, status: record.status };
  if (record.result) v.result = record.result;
  if (record.tamperedLocator) v.tamperedLocator = record.tamperedLocator;
  if (record.reusedFrom) v.reusedFrom = record.reusedFrom;
  return v;
}

/** Identifies "the same locators" (F-003-AC8): sha256 of the job's canonical JSON. */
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
