import type { Job } from '@/lib/locators';
import type { RunnerLimits, RunResult, RunView } from '@/lib/runner';
import { RunnerRefusedError, RunnerUnavailableError, type RunnerClient } from '@/server/verification/runner-client';

/**
 * The runner's API in memory, for F-005's tests and the seed (`scripts/seed.ts`);
 * never used by the app. Each new run is `running`
 * until it ends: on the next GET (autoFinish) or when the test calls finish().
 * Its outcome comes from the script, by the run's number (0-based).
 * `tests/unit/runner-contract.test.ts` checks its answers against the runner's
 * published schemas.
 */

export type ScriptedOutcome =
  { verdict: RunResult['verdict']; reason?: string; machineId?: string; costCents?: number } | 'infrastructure_error';

export const passed: ScriptedOutcome = { verdict: 'passed', reason: 'ok' };
export const rejected: ScriptedOutcome = { verdict: 'rejected', reason: 'statement_mismatch' };
export const couldntFinish: ScriptedOutcome = { verdict: 'couldnt_finish', reason: 'timeout' };
export const always = (outcome: ScriptedOutcome) => () => outcome;

const hex = (char: string, length: number) => char.repeat(length);

export class FakeRunner implements RunnerClient {
  readonly limitsAnswer: RunnerLimits = {
    vcpus: 4,
    memoryGb: 16,
    diskGb: 150,
    timeLimitMs: 6 * 3_600_000,
    maxCostCents: 100,
    maxConcurrentRuns: 4,
  };
  /** Every startRun call's key, in order, including repeats of a known key. */
  readonly requests: string[] = [];
  /** New runs only, in order of creation. */
  readonly created: Array<{ id: string; key: string; job: Job }> = [];
  /** Every call fails as if the runner were down. */
  unavailable = false;
  /** Every call is refused, as with a wrong platform key. */
  refused = false;
  autoFinish: boolean;

  private readonly views = new Map<string, RunView>();
  private readonly byKey = new Map<string, string>();
  private readonly outcomes = new Map<string, ScriptedOutcome>();

  constructor(
    private readonly script: (runIndex: number, job: Job) => ScriptedOutcome,
    options: { autoFinish?: boolean } = {},
  ) {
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
    this.outcomes.set(id, this.script(index, job));
    this.views.set(id, { id, status: 'running', result: null, error: null });
    return structuredClone(this.views.get(id)!);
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
      this.views.set(id, {
        id,
        status: 'infrastructure_error',
        result: null,
        error: { message: 'the machine did not start', costCents: 3 },
      });
      return;
    }
    const machineId = outcome.machineId ?? `machine-${id}`;
    this.views.set(id, {
      id,
      status: 'finished',
      error: null,
      result: {
        verdict: outcome.verdict,
        reason: outcome.reason ?? (outcome.verdict === 'passed' ? 'ok' : 'statement_mismatch'),
        message: `fake ${outcome.verdict}`,
        hashes: { submission: hex('2', 64) },
        versions: { lean: 'v4.34.0' },
        logs: { 'check.log': `checked on ${machineId}` },
        machineId,
        durationMs: 60_000,
        costCents: outcome.costCents ?? 10,
        rerun: `docker run --rm ghcr.io/theproofnetwork/lean-verifier@sha256:${hex('d', 64)} check # ${id}`,
      },
    });
  }

  private guard(): void {
    if (this.unavailable) throw new RunnerUnavailableError('the runner is down');
    if (this.refused) throw new RunnerRefusedError(401, 'wrong platform key');
  }
}
