/**
 * The runner's published API (runner/schemas/, generated from the Rust code)
 * against what the platform assumes: the job schema it validates with, the
 * Zod types it parses answers with, and the fake runner F-005's tests use.
 */
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { GitRef, LeanName, SubmissionLocator } from '@/lib/locators';
import { RUNNER_ERROR_CODES, RunnerLimits, RunView } from '@/lib/runner';
import { InvalidJobError, parseJob } from '@/server/verification/job';
import platformJobSchema from '@/server/verification/job.schema.json';
import { FakeRunner } from '../fake-runner';

const runnerSchema = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../runner/schemas/${name}.schema.json`, import.meta.url), 'utf8')) as object;
// The Rust schemas carry `format: uint64`; ajv needn't know it to check the shape.
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validRun = ajv.compile(runnerSchema('run'));
const validLimits = ajv.compile(runnerSchema('limits'));

const hex = (char: string, length: number) => char.repeat(length);
const job = () => ({
  challenge: {
    snapshot: { commit: hex('a', 40), sha256: hex('1', 64), bundleSha256: hex('4', 64) },
    module: 'Challenge',
    theorem: 'Challenge.main',
  },
  submission: {
    snapshot: { commit: hex('b', 40), sha256: hex('2', 64), bundleSha256: hex('5', 64) },
    module: 'Solution',
  },
  verifier: {
    git: {
      repoUrl: 'https://github.com/theproofnetwork/proofexchange.org',
      commit: hex('c', 40),
      sha256: hex('3', 64),
    },
    folder: 'verifiers/lean',
    image: `ghcr.io/theproofnetwork/lean-verifier@sha256:${hex('d', 64)}`,
  },
});

function expectRun(view: unknown): void {
  expect(validRun(view), JSON.stringify(validRun.errors)).toBe(true);
  expect(RunView.safeParse(view).success).toBe(true);
}

describe('the runner API contract', () => {
  it('F-005-AC8 the platform validates with exactly the runner’s published job schema', () => {
    expect(platformJobSchema).toEqual(runnerSchema('job'));
  });

  it('the platform knows exactly the runner’s published error codes', () => {
    const schema = runnerSchema('error') as { $defs: { ErrorCode: { enum: string[] } } };
    expect([...RUNNER_ERROR_CODES].sort()).toEqual([...schema.$defs.ErrorCode.enum].sort());
  });

  it('the fake runner answers like the published API: running, finished, infrastructure_error', async () => {
    const runner = new FakeRunner((i) => (i === 0 ? { verdict: 'passed' } : 'infrastructure_error'), {
      autoFinish: false,
    });
    const a = await runner.startRun(job(), 'k1');
    const b = await runner.startRun(job(), 'k2');
    expectRun(a);
    runner.finish(a.id);
    runner.finish(b.id);
    expectRun(await runner.getRun(a.id));
    expectRun(await runner.getRun(b.id));
    const limits = await runner.limits();
    expect(validLimits(limits)).toBe(true);
    expect(RunnerLimits.parse(limits)).toEqual(limits);
  });
});

describe('F-005-AC8: parseJob', () => {
  type J = ReturnType<typeof job>;
  const invalid: Array<[string, (j: J) => unknown]> = [
    [
      'an http verifier repository',
      (j) => ({ ...j, verifier: { ...j.verifier, git: { ...j.verifier.git, repoUrl: 'http://github.com/x/y' } } }),
    ],
    [
      'a snapshot without its bundle hash',
      (j) => ({ ...j, submission: { ...j.submission, snapshot: { commit: hex('b', 40), sha256: hex('2', 64) } } }),
    ],
    [
      'an empty bundle hash (a challenge from before snapshots)',
      (j) => ({ ...j, challenge: { ...j.challenge, snapshot: { ...j.challenge.snapshot, bundleSha256: '' } } }),
    ],
    [
      'a repository in place of a snapshot (the old format)',
      (j) => ({
        ...j,
        submission: {
          git: { repoUrl: 'https://github.com/x/y', commit: hex('b', 40), sha256: hex('2', 64) },
          module: 'S',
        },
      }),
    ],
    ['an image pinned by tag', (j) => ({ ...j, verifier: { ...j.verifier, image: 'ghcr.io/x/lean:latest' } })],
    ['a missing verifier folder', (j) => ({ ...j, verifier: { git: j.verifier.git, image: j.verifier.image } })],
    ['a folder escaping the repository', (j) => ({ ...j, verifier: { ...j.verifier, folder: '../etc' } })],
    ['an unknown field', (j) => ({ ...j, extra: true })],
    [
      'shell characters in a module name',
      (j) => ({ ...j, submission: { ...j.submission, module: 'Solution;rm -rf /' } }),
    ],
    [
      'a short commit id',
      (j) => ({ ...j, submission: { ...j.submission, snapshot: { ...j.submission.snapshot, commit: 'abc123' } } }),
    ],
    [
      'a verifier repository outside GitHub',
      (j) => ({ ...j, verifier: { ...j.verifier, git: { ...j.verifier.git, repoUrl: 'https://gitlab.com/x/y' } } }),
    ],
    [
      'a GitHub lookalike host',
      (j) => ({
        ...j,
        verifier: { ...j.verifier, git: { ...j.verifier.git, repoUrl: 'https://github.com.127.0.0.1.nip.io/x/y' } },
      }),
    ],
    [
      'a non-ASCII theorem name (Cyrillic і)',
      (j) => ({ ...j, challenge: { ...j.challenge, theorem: 'Challenge.ma\u0456n' } }),
    ],
    ['not an object at all', () => 'job'],
  ];

  it.each(invalid)('F-005-AC8 refuses %s', (_name, mutate) => {
    expect(() => parseJob(mutate(job()))).toThrow(InvalidJobError);
  });

  it('F-005-AC8 accepts a job that matches the schema', () => {
    expect(parseJob(job())).toEqual(job());
  });
});

/**
 * The same rules in the API's own validation (`lib/locators.ts`), so a user
 * sees the error when they submit, not as `invalid_job` from the runner later.
 */
describe('F-005-AC8: locators refuse what the runner would', () => {
  const git = { repoUrl: 'https://github.com/example/solution', commit: hex('b', 40) };

  it.each([
    'https://gitlab.com/example/solution',
    'https://github.com.127.0.0.1.nip.io/example/solution',
    'https://github.com:8443/example/solution',
    'http://github.com/example/solution',
  ])('refuses the repository %s', (repoUrl) => {
    const parsed = GitRef.safeParse({ ...git, repoUrl });
    expect(parsed.success).toBe(false);
  });

  it('refuses a hash from the user: the platform computes it from its snapshot', () => {
    expect(GitRef.safeParse({ ...git, sha256: hex('2', 64) }).success).toBe(false);
  });

  it('accepts a GitHub repository, with or without :443', () => {
    expect(GitRef.safeParse(git).success).toBe(true);
    expect(GitRef.safeParse({ ...git, repoUrl: 'https://github.com:443/example/solution' }).success).toBe(true);
  });

  it.each(['Solution.ma\u0456n', 'Lösung', 'α'])('refuses the non-ASCII Lean name %s', (name) => {
    expect(LeanName.safeParse(name).success).toBe(false);
    expect(SubmissionLocator.safeParse({ git, module: name }).success).toBe(false);
  });

  it("accepts ASCII Lean names with ', ! and ?", () => {
    for (const name of ['Solution', 'Mathlib.Data.Nat.Basic', "foo'", 'bar!', 'baz?', '_x.y_1']) {
      expect(LeanName.safeParse(name).success, name).toBe(true);
    }
  });
});
