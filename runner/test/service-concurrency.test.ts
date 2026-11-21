/**
 * Several runs at a time, recovery after a restart, and the sweeper leaving
 * running machines alone. Uses a provider whose runs wait until the test
 * releases them, so "at the same time" is observable.
 */
import { describe, expect, it } from 'vitest';
import { MemoryAlarms } from '../src/alarms.ts';
import { MonthlyBudget } from '../src/budget.ts';
import { InMemoryEvidenceStore } from '../src/evidence.ts';
import type { Machine, MachineProvider, StepOutput, StepResult } from '../src/machines.ts';
import { jobKey, VerificationService } from '../src/service.ts';
import { InMemorySubmissionStore } from '../src/store.ts';
import { honestHasher, makeJob, REJECTED } from './helpers.ts';

/** Every run rejects, but only once the test releases its machine. */
class GatedProvider implements MachineProvider {
  readonly name = 'gated';
  readonly isolation = 'vm' as const;
  readonly live = new Set<string>();
  /** Submission commit of each created machine, in creation order. */
  readonly started: string[] = [];
  private readonly gates = new Map<string, () => void>();
  private count = 0;

  async create(): Promise<Machine> {
    const id = `m-${this.count++}`;
    this.live.add(id);
    let submissionCommit = '';
    const gate = new Promise<void>((resolve) => this.gates.set(id, resolve));
    return {
      id,
      runStep: async (step, _image, jobJson): Promise<StepResult> => {
        if (step === 'prepare') {
          submissionCommit = (JSON.parse(jobJson) as { submission: { git: { commit: string } } }).submission.git.commit;
          this.started.push(submissionCommit);
        } else {
          await gate;
        }
        return { exitCode: 0, timedOut: false, outOfMemory: false };
      },
      readOutput: async (): Promise<StepOutput> => ({ verdictJson: JSON.stringify(REJECTED), logs: {} }),
    };
  }

  async destroy(id: string): Promise<void> {
    this.live.delete(id);
  }

  async listMachines(): Promise<string[]> {
    return [...this.live];
  }

  maxCost(): number {
    return 1;
  }

  cost(): number {
    return 1;
  }

  /** Lets every waiting run finish. */
  releaseAll(): void {
    for (const release of this.gates.values()) release();
  }
}

const commit = (n: number) => String(n).padStart(40, '0');
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

function build(options: { maxConcurrentRuns?: number; budgetCents?: number } = {}) {
  const jobs = Array.from({ length: 6 }, (_, i) => makeJob({ submissionCommit: commit(i) }));
  const provider = new GatedProvider();
  const store = new InMemorySubmissionStore();
  const alarms = new MemoryAlarms();
  let time = Date.UTC(2026, 10, 21);
  let n = 0;
  const service = new VerificationService(
    {
      provider,
      hasher: honestHasher(...jobs),
      store,
      budget: new MonthlyBudget(options.budgetCents ?? 1_000, () => time),
      evidence: new InMemoryEvidenceStore(),
      alarms,
      now: () => time++,
      newId: () => `sub-${++n}`,
    },
    options.maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns: options.maxConcurrentRuns },
  );
  return { jobs, provider, store, alarms, service };
}

describe('several runs at a time', () => {
  it('starts up to maxConcurrentRuns runs, strictly in order of submission', async () => {
    const { jobs, provider, service } = build({ maxConcurrentRuns: 4 });
    for (const job of jobs) await service.submit(job);

    const processing = service.processQueue();
    await settle();
    expect(provider.started).toEqual([0, 1, 2, 3].map(commit));
    expect(provider.live.size).toBe(4);

    provider.releaseAll();
    await settle();
    provider.releaseAll();
    expect(await processing).toBe(6);
    expect(provider.started).toEqual([0, 1, 2, 3, 4, 5].map(commit));
    expect(provider.live.size).toBe(0);
  });

  it('defaults to 4 runs at a time', async () => {
    const { jobs, provider, service } = build();
    for (const job of jobs) await service.submit(job);
    const processing = service.processQueue();
    await settle();
    expect(provider.live.size).toBe(4);
    provider.releaseAll();
    await settle();
    provider.releaseAll();
    await processing;
  });

  it('F-003-AC10: reserves budget per run, so only affordable runs start', async () => {
    const { jobs, provider, service } = build({ budgetCents: 2 });
    for (const job of jobs) await service.submit(job);
    const processing = service.processQueue();
    await settle();
    expect(provider.started).toEqual([0, 1].map(commit));
    provider.releaseAll();
    expect(await processing).toBe(2);
  });
});

describe('F-003-AC11: the sweeper', () => {
  it('leaves machines of running runs alone', async () => {
    const { jobs, provider, service } = build({ maxConcurrentRuns: 2 });
    await service.submit(jobs[0]);
    const processing = service.processQueue();
    await settle();
    expect(provider.live.size).toBe(1);
    expect(await service.sweep()).toEqual([]);
    expect(provider.live.size).toBe(1);
    provider.releaseAll();
    await processing;
    expect(provider.live.size).toBe(0);
  });
});

describe('recovery after a restart', () => {
  it('puts interrupted runs back into the queue as a failure on our side', async () => {
    const { store, service } = build();
    const job = makeJob();
    await store.add({ id: 'crashed', job, key: jobKey(job), submittedAt: 1, status: 'running', infraFailures: 0 });
    expect(await service.recoverInterrupted()).toBe(1);
    const record = await store.get('crashed');
    expect(record?.status).toBe('queued');
    expect(record?.infraFailures).toBe(1);
    expect(record?.submittedAt).toBe(1);
  });

  it('F-003-AC5: stalls a submission whose retries are used up, with an alarm', async () => {
    const { store, alarms, service } = build();
    const job = makeJob();
    await store.add({ id: 'crashed', job, key: jobKey(job), submittedAt: 1, status: 'running', infraFailures: 3 });
    await service.recoverInterrupted();
    expect((await store.get('crashed'))?.status).toBe('stalled');
    expect(alarms.raised.map((a) => a.kind)).toEqual(['retries_exhausted']);
  });
});
