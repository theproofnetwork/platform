/** Test helpers for F-005: jobs in the runner's format and a scriptable fake runner. */
import { MemoryAlarms } from '../src/alarms.ts';
import { MonthlyBudget, type Budget } from '../src/budget.ts';
import { InMemoryEvidenceStore } from '../src/evidence.ts';
import type { Job } from '../src/job.ts';
import { RunnerRefusedError, RunnerUnavailableError, type RunnerClient, type RunnerLimits, type RunResult, type RunView } from '../src/runner-client.ts';
import { VerificationService, type DecidedSubmission, type ServiceConfig } from '../src/service.ts';
import { InMemorySubmissionStore, type SubmissionStore } from '../src/store.ts';

const hex = (char: string, length: number) => char.repeat(length);

/** A job that matches runner/schemas/job.schema.json. `n` makes the submission distinct. */
export function runnerJob(n = 0): Job {
  return {
    challenge: {
      git: { repoUrl: 'https://github.com/example/challenge', commit: hex('a', 40), sha256: hex('1', 64) },
      module: 'Challenge',
      theorem: 'Challenge.main',
    },
    submission: {
      git: { repoUrl: 'https://github.com/example/solution', commit: String(n).padStart(40, '0'), sha256: hex('2', 64) },
      module: 'Solution',
    },
    verifier: {
      git: { repoUrl: 'https://github.com/theproofnetwork/proofexchange.org', commit: hex('c', 40), sha256: hex('3', 64) },
      folder: 'verifiers/lean',
      image: `ghcr.io/theproofnetwork/lean-verifier@sha256:${hex('d', 64)}`,
    },
  };
}

export type Outcome = { verdict: RunResult['verdict']; reason?: string; machineId?: string; costCents?: number } | 'infrastructure_error';

export const passed: Outcome = { verdict: 'passed', reason: 'ok' };
export const rejected: Outcome = { verdict: 'rejected', reason: 'statement_mismatch' };
export const couldntFinish: Outcome = { verdict: 'couldnt_finish', reason: 'timeout' };

/**
 * Implements the runner API in memory. Every new run is "running" until it
 * ends: on the next GET (autoFinish) or when the test calls finish(). Its
 * outcome comes from the script, by the run's number (0-based).
 */
export class FakeRunner implements RunnerClient {
  readonly limitsAnswer: RunnerLimits = { vcpus: 4, memoryGb: 16, diskGb: 150, timeLimitMs: 6 * 3_600_000, maxCostCents: 100, maxConcurrentRuns: 4 };
  /** Every startRun call, in order, including repeats of a known key. */
  readonly requests: string[] = [];
  /** New runs only, in order of creation. */
  readonly created: Array<{ id: string; key: string; job: Job }> = [];
  /** When set, every call fails as if the runner were down. */
  unavailable = false;
  /** When set, every call is refused (e.g. a wrong platform key). */
  refused = false;
  autoFinish: boolean;

  private readonly script: (runIndex: number) => Outcome;
  private readonly views = new Map<string, RunView>();
  private readonly byKey = new Map<string, string>();
  private readonly outcomes = new Map<string, Outcome>();

  constructor(script: (runIndex: number) => Outcome, options: { autoFinish?: boolean } = {}) {
    this.script = script;
    this.autoFinish = options.autoFinish ?? true;
  }

  async startRun(job: Job, idempotencyKey: string): Promise<RunView> {
    this.guard();
    this.requests.push(idempotencyKey);
    const known = this.byKey.get(idempotencyKey);
    if (known) return structuredClone(this.views.get(known)!);
    const index = this.created.length;
    const id = `run-${index}`;
    this.created.push({ id, key: idempotencyKey, job });
    this.byKey.set(idempotencyKey, id);
    this.outcomes.set(id, this.script(index));
    this.views.set(id, { id, status: 'running' });
    return { id, status: 'running' };
  }

  async getRun(id: string): Promise<RunView> {
    this.guard();
    const view = this.views.get(id);
    if (!view) throw new RunnerRefusedError(404, `unknown run ${id}`);
    if (view.status === 'running' && this.autoFinish) this.finish(id);
    return structuredClone(this.views.get(id)!);
  }

  async limits(): Promise<RunnerLimits> {
    this.guard();
    return { ...this.limitsAnswer };
  }

  /** Ends a run with its scripted outcome. */
  finish(id: string): void {
    const outcome = this.outcomes.get(id);
    if (!outcome) throw new Error(`unknown run ${id}`);
    if (outcome === 'infrastructure_error') {
      this.views.set(id, { id, status: 'infrastructure_error', error: { message: 'the machine did not start', costCents: 0 } });
      return;
    }
    this.views.set(id, {
      id,
      status: 'finished',
      result: {
        verdict: outcome.verdict,
        reason: outcome.reason ?? (outcome.verdict === 'passed' ? 'ok' : 'statement_mismatch'),
        message: `fake ${outcome.verdict}`,
        hashes: { solution: hex('2', 64) },
        versions: { lean: 'v4.34.0' },
        logs: { 'check.log': `checked on ${outcome.machineId ?? `machine-${id}`}` },
        machineId: outcome.machineId ?? `machine-${id}`,
        durationMs: 60_000,
        costCents: outcome.costCents ?? 10,
        rerun: `docker run … ${id}`,
      },
    });
  }

  private guard(): void {
    if (this.unavailable) throw new RunnerUnavailableError('the runner is down');
    if (this.refused) throw new RunnerRefusedError(401, 'wrong platform key');
  }
}

export interface Harness {
  service: VerificationService;
  runner: FakeRunner;
  store: SubmissionStore;
  evidence: InMemoryEvidenceStore;
  alarms: MemoryAlarms;
  budget: Budget;
  decided: DecidedSubmission[];
  clock: { now: () => number; advance: (ms: number) => void };
}

export function harness(
  script: (runIndex: number) => Outcome,
  options: { budget?: Budget; budgetCents?: number; store?: SubmissionStore; runner?: FakeRunner; client?: RunnerClient; config?: Partial<ServiceConfig> } = {},
): Harness {
  let time = Date.UTC(2026, 10, 21);
  const clock = { now: () => time, advance: (ms: number) => void (time += ms) };
  const runner = options.runner ?? new FakeRunner(script);
  const store = options.store ?? new InMemorySubmissionStore();
  const evidence = new InMemoryEvidenceStore();
  const alarms = new MemoryAlarms();
  const budget = options.budget ?? new MonthlyBudget(options.budgetCents ?? 1_000_000, clock.now);
  const decided: DecidedSubmission[] = [];
  let n = 0;
  const service = new VerificationService(
    {
      runner: options.client ?? runner,
      store,
      budget,
      evidence,
      alarms,
      onDecided: (d) => void decided.push(d),
      now: () => {
        time += 1; // every submission gets its own moment, so the queue order is exact
        return time;
      },
      newId: () => `sub-${++n}`,
    },
    options.config,
  );
  return { service, runner, store, evidence, alarms, budget, decided, clock };
}

/** Ticks until a tick neither ends nor sends a run. */
export async function drain(service: VerificationService, maxTicks = 100): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    const { ended, sent } = await service.tick();
    if (ended === 0 && sent === 0) return;
  }
  throw new Error(`still busy after ${maxTicks} ticks`);
}
