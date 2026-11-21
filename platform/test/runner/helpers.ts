import { FakeClock, FakeProvider, type FakeBehavior, type FakeProviderOptions } from '../../src/runner/adapters/fake.ts';
import { MemoryAlarms } from '../../src/runner/alarms.ts';
import { MonthlyBudget } from '../../src/runner/budget.ts';
import type { Job, VerdictFile } from '../../src/runner/contract.ts';
import { InMemoryEvidenceStore } from '../../src/runner/evidence.ts';
import { TableHasher } from '../../src/runner/locators.ts';
import { VerificationService, type ServiceConfig } from '../../src/runner/service.ts';
import { InMemorySubmissionStore } from '../../src/runner/store.ts';

const hex = (char: string, length: number) => char.repeat(length);

export function makeJob(overrides: { submissionCommit?: string; submissionModule?: string } = {}): Job {
  return {
    challenge: {
      git: { repoUrl: 'https://github.com/example/challenge', commit: hex('a', 40), sha256: hex('1', 64) },
      module: 'Challenge',
      theorem: 'Challenge.main',
    },
    submission: {
      git: { repoUrl: 'https://github.com/example/solution', commit: overrides.submissionCommit ?? hex('b', 40), sha256: hex('2', 64) },
      module: overrides.submissionModule ?? 'Solution',
    },
    verifier: {
      git: { repoUrl: 'https://github.com/theproofnetwork/lean-verifier', commit: hex('c', 40), sha256: hex('3', 64) },
      image: `ghcr.io/theproofnetwork/lean-verifier@sha256:${hex('d', 64)}`,
    },
  };
}

export const PASSED: VerdictFile = { verdict: 'passed', reason: 'ok', message: 'The proof checks.', hashes: { solution: hex('2', 64) }, versions: { lean: 'v4.34.0' } };
export const REJECTED: VerdictFile = { verdict: 'rejected', reason: 'statement_mismatch', message: 'The statement differs.', hashes: {}, versions: { lean: 'v4.34.0' } };

export const pass = (): FakeBehavior => ({ kind: 'verdict', verdict: PASSED });
export const reject = (): FakeBehavior => ({ kind: 'verdict', verdict: REJECTED });

/** A hasher that confirms every locator of these jobs. */
export function honestHasher(...jobs: Job[]): TableHasher {
  const hasher = new TableHasher();
  for (const job of jobs) {
    for (const git of [job.challenge.git, job.submission.git, job.verifier.git]) hasher.set(git, git.sha256);
  }
  return hasher;
}

export interface Setup {
  service: VerificationService;
  provider: FakeProvider;
  store: InMemorySubmissionStore;
  evidence: InMemoryEvidenceStore;
  alarms: MemoryAlarms;
  budget: MonthlyBudget;
  clock: FakeClock;
  hasher: TableHasher;
}

export function setup(
  script: (runIndex: number) => FakeBehavior,
  options: { jobs?: Job[]; budgetCents?: number; provider?: FakeProviderOptions; config?: Partial<ServiceConfig> } = {},
): Setup {
  const clock = new FakeClock();
  const provider = new FakeProvider(script, { clock, ...options.provider });
  const store = new InMemorySubmissionStore();
  const evidence = new InMemoryEvidenceStore();
  const alarms = new MemoryAlarms();
  const budget = new MonthlyBudget(options.budgetCents ?? 1_000_000, clock.now);
  const hasher = honestHasher(...(options.jobs ?? [makeJob()]));
  let n = 0;
  const service = new VerificationService(
    { provider, hasher, store, budget, evidence, alarms, now: clock.now, newId: () => `sub-${++n}` },
    options.config,
  );
  return { service, provider, store, evidence, alarms, budget, clock, hasher };
}
