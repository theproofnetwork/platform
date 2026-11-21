/**
 * The verification service (F-003): takes submissions, starts runs in order
 * of submission within the monthly budget (several at a time), retries
 * failures on our side, needs two agreeing runs for a pass, and publishes
 * evidence for every verdict.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Alarms } from './alarms.ts';
import type { Budget, Reservation } from './budget.ts';
import { Job, MACHINE, RUNNER_REASONS, type MachineSpec } from './contract.ts';
import { rerunScript } from './docker-commands.ts';
import type { EvidenceRecord, EvidenceStore } from './evidence.ts';
import { findTampered, SourceUnavailableError, type ContentHasher } from './locators.ts';
import { InfrastructureError, type Machine, type MachineProvider } from './machines.ts';
import { runOnce, type RunResult } from './run-once.ts';
import type { FinalResult, SubmissionRecord, SubmissionStatus, SubmissionStore } from './store.ts';

export interface ServiceDeps {
  provider: MachineProvider;
  hasher: ContentHasher;
  store: SubmissionStore;
  budget: Budget;
  evidence: EvidenceStore;
  alarms: Alarms;
  now?: () => number;
  newId?: () => string;
}

export interface ServiceConfig {
  /** Retries after failures on our side (F-003: "up to 3 times"). */
  maxRetries: number;
  timeLimitMs: number;
  /** Runs at the same time. They still start strictly in order of submission. */
  maxConcurrentRuns: number;
  /**
   * Allows a provider without VM isolation. Only for development with trusted
   * test verifiers; untrusted submissions need their own kernel per run.
   */
  allowUnisolated: boolean;
}

export const DEFAULT_CONFIG: ServiceConfig = {
  maxRetries: 3,
  timeLimitMs: MACHINE.timeLimitMs,
  maxConcurrentRuns: 4,
  allowUnisolated: false,
};

export interface SubmissionView {
  id: string;
  status: SubmissionStatus;
  result?: FinalResult;
  tamperedLocator?: string;
  reusedFrom?: string;
}

type Start = 'blocked' | 'settled' | { reservation: Reservation };

export class VerificationService {
  private readonly deps: Required<ServiceDeps>;
  private readonly config: ServiceConfig;
  /** The provider as runs see it: every machine is "busy" from create until destroy. */
  private readonly tracked: MachineProvider;
  private readonly busyMachines = new Set<string>();
  private activeRuns = 0;

  constructor(deps: ServiceDeps, config: Partial<ServiceConfig> = {}) {
    this.deps = { now: Date.now, newId: randomUUID, ...deps };
    this.config = { ...DEFAULT_CONFIG, ...config };
    if (!Number.isInteger(this.config.maxConcurrentRuns) || this.config.maxConcurrentRuns < 1) {
      throw new Error('maxConcurrentRuns must be a positive integer');
    }
    if (deps.provider.isolation !== 'vm' && !this.config.allowUnisolated) {
      throw new Error(`provider "${deps.provider.name}" doesn't isolate runs in their own VM; it may only be used with allowUnisolated for trusted test verifiers`);
    }
    this.tracked = trackMachines(deps.provider, this.busyMachines);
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
   * Starts runs, oldest submission first, up to `maxConcurrentRuns` at a time,
   * and waits for them. Stops starting when the queue is empty or the budget
   * can't cover the next run (F-003-AC10): a later submission never jumps
   * ahead of an earlier one. Returns the number of runs started.
   */
  async processQueue(): Promise<number> {
    let started = 0;
    let failure: unknown;
    const inFlight = new Set<Promise<void>>();
    for (;;) {
      while (failure === undefined && inFlight.size < this.config.maxConcurrentRuns) {
        const [next] = await this.deps.store.queued();
        if (!next) break;
        const start = await this.prepare(next);
        if (start === 'blocked') break;
        if (start === 'settled') continue;
        started++;
        const task: Promise<void> = this.execute(next, start.reservation)
          .catch((error: unknown) => {
            failure ??= error;
          })
          .finally(() => inFlight.delete(task));
        inFlight.add(task);
      }
      if (inFlight.size === 0) {
        if (failure !== undefined) throw failure;
        return started;
      }
      // A finished run may have freed budget or queued its confirming second run.
      await Promise.race(inFlight);
    }
  }

  /**
   * Puts submissions that were running when the runner stopped back into the
   * queue, counting the interruption as a failure on our side. Call it once at
   * startup, before processing; their leftover machines are found by sweep().
   */
  async recoverInterrupted(): Promise<number> {
    if (this.activeRuns > 0) throw new Error('recoverInterrupted() must not be called while runs are in progress');
    const interrupted = await this.deps.store.listByStatus('running');
    for (const record of interrupted) {
      await this.onInfrastructureFailure(record, new InfrastructureError('the runner stopped while this run was in progress'));
    }
    return interrupted.length;
  }

  /** Destroys machines that are no longer used by any run (F-003-AC11). */
  async sweep(): Promise<string[]> {
    const leftover = (await this.deps.provider.listMachines()).filter((id) => !this.busyMachines.has(id));
    for (const machineId of leftover) {
      await this.deps.provider.destroy(machineId);
      await this.deps.alarms.raise({ kind: 'machine_left_over', machineId, message: `machine ${machineId} was left over and has been destroyed` });
    }
    return leftover;
  }

  /** Everything before a run starts: the tamper check, the budget, marking it running. */
  private async prepare(record: SubmissionRecord): Promise<Start> {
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

    const reservation = await this.deps.budget.tryReserve(this.deps.provider.maxCost(this.config.timeLimitMs));
    if (!reservation) return 'blocked';
    record.status = 'running';
    await this.deps.store.update(record);
    return { reservation };
  }

  private async execute(record: SubmissionRecord, reservation: Reservation): Promise<void> {
    this.activeRuns++;
    const started = this.deps.now();
    try {
      let run: RunResult;
      try {
        run = await runOnce(record.job, this.tracked, {
          now: this.deps.now,
          timeLimitMs: this.config.timeLimitMs,
          onDestroyFailed: (machineId) => {
            void this.deps.alarms.raise({ kind: 'machine_left_over', machineId, submissionId: record.id, message: `machine ${machineId} could not be destroyed` });
          },
        });
      } catch (error) {
        await this.deps.budget.settle(reservation, this.deps.provider.cost(this.deps.now() - started));
        if (!(error instanceof InfrastructureError)) throw error;
        await this.onInfrastructureFailure(record, error);
        return;
      }
      await this.deps.budget.settle(reservation, this.deps.provider.cost(run.durationMs));
      await this.afterRun(record, run);
    } finally {
      this.activeRuns--;
    }
  }

  private async afterRun(record: SubmissionRecord, run: RunResult): Promise<void> {
    if (record.firstRun) {
      // The confirming second run (F-003-AC6).
      const first = record.firstRun;
      if (run.verdict === 'passed') {
        await this.decide(record, { verdict: 'passed', reason: run.reason, message: run.message }, [first, run]);
        return;
      }
      await this.deps.alarms.raise({
        kind: 'runs_disagree',
        submissionId: record.id,
        message: `first run passed on ${first.machineId}, second run on ${run.machineId} ended ${run.verdict} (${run.reason})`,
      });
      await this.decide(record, { verdict: 'couldnt_finish', reason: RUNNER_REASONS.runsDisagree, message: 'Two runs on different machines disagreed.' }, [first, run]);
      return;
    }
    if (run.verdict === 'passed') {
      // Back into the queue at its original position, for the second run.
      record.firstRun = run;
      record.status = 'queued';
      await this.deps.store.update(record);
      return;
    }
    await this.decide(record, { verdict: run.verdict, reason: run.reason, message: run.message }, [run]);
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

/**
 * Wraps a provider so every machine counts as busy from create until its
 * destroy is attempted. The sweeper leaves busy machines alone; a machine
 * whose destroy failed is no longer busy, so the sweeper removes it.
 */
function trackMachines(provider: MachineProvider, busy: Set<string>): MachineProvider {
  return {
    name: provider.name,
    isolation: provider.isolation,
    async create(spec: MachineSpec): Promise<Machine> {
      const machine = await provider.create(spec);
      busy.add(machine.id);
      return machine;
    },
    async destroy(machineId: string): Promise<void> {
      busy.delete(machineId);
      await provider.destroy(machineId);
    },
    listMachines: () => provider.listMachines(),
    maxCost: (timeLimitMs: number) => provider.maxCost(timeLimitMs),
    cost: (durationMs: number) => provider.cost(durationMs),
  };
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
