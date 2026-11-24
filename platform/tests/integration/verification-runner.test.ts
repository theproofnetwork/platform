/**
 * F-005 Verification against a real runner (F-003), not the fake one: the
 * runner's HTTP API with `RUNNER_PROVIDER=docker` and the trusted test
 * verifier `verifiers/fake`, whose `check` is chosen by the submission's
 * module name (`Pass`, `Reject`, `Crash`, `Tampered`, …).
 *
 * Challenges and submissions are snapshotted for real (`server/snapshots/`) from
 * local repositories standing in for GitHub, into a folder the runner reads
 * (`RUNNER_SNAPSHOTS=dir:<folder>`).
 *
 * Skipped unless a runner is configured. `npm run test:runner` builds the
 * verifier image, starts a local runner and runs this file; or by hand:
 *
 *   RUNNER_URL=http://127.0.0.1:8090 RUNNER_API_KEY=<key> RUNNER_TEST_SNAPSHOTS=<the runner's dir: folder> \
 *   RUNNER_TEST_IMAGE=sha256:<local image id> npx vitest run tests/integration/verification-runner.test.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges, markets, submissions, verifiers } from '@/db/schema';
import type { GitRef, SubmissionLocator } from '@/lib/locators';
import { createChallenge } from '@/server/challenges';
import { createMarket } from '@/server/engine';
import { getSnapshotter, gitSnapshotter, setSnapshotter, type Snapshotter } from '@/server/snapshots';
import { dirStore } from '@/server/snapshots/store';
import { createSubmission } from '@/server/submissions';
import { MemoryAlarms } from '@/server/verification/alarms';
import { Budget } from '@/server/verification/budget';
import { jobOf } from '@/server/verification/job';
import { HttpRunnerClient, RunnerRefusedError } from '@/server/verification/runner-client';
import { Verification } from '@/server/verification/service';
import { findEvidence } from '@/server/views';
import { closePool, db, makeTrader, makeVerifier, resetDatabase } from './helpers';

const RUNNER_URL = process.env.RUNNER_URL;
const RUNNER_API_KEY = process.env.RUNNER_API_KEY;
const IMAGE = process.env.RUNNER_TEST_IMAGE;
const SNAPSHOTS = process.env.RUNNER_TEST_SNAPSHOTS;
const configured = Boolean(RUNNER_URL && RUNNER_API_KEY && IMAGE && SNAPSHOTS);

/** How long one submission may take to reach a verdict (both runs of a pass). */
const VERDICT_TIMEOUT_MS = 120_000;
const FINAL = new Set(['passed', 'rejected', 'couldnt_finish', 'stalled']);

let marketId: string;
let accountId: string;

function runner(apiKey = RUNNER_API_KEY!) {
  return new HttpRunnerClient({ baseUrl: RUNNER_URL!, apiKey });
}

function setup() {
  const alarms = new MemoryAlarms();
  const budget = new Budget(db, 1_000_000);
  const verification = new Verification({ db, runner: runner(), budget, alarms });
  return { alarms, verification };
}

// -- repositories standing in for GitHub ----------------------------------------

let work: string;
/** `https://github.com/example/<name>` → a local repository. */
const local = new Map<string, string>();
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { env: gitEnv })
    .toString()
    .trim();

/** A repository with one file; returns its GitHub-looking URL. */
function makeRepo(name: string, file: string, content: string): string {
  const dir = path.join(work, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, file), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first');
  const url = `https://github.com/example/${name}`;
  local.set(url, dir);
  return url;
}

/** A new commit in a repository, so no stored verdict is reused across tests. */
function newCommit(url: string): string {
  const dir = local.get(url)!;
  git(dir, 'commit', '-q', '--allow-empty', '-m', `commit ${crypto.randomUUID()}`);
  return git(dir, 'rev-parse', 'HEAD');
}

/** The real snapshotter, reading the local repository for a GitHub URL. */
function localSnapshotter(): Snapshotter {
  const inner = gitSnapshotter(dirStore(SNAPSHOTS!), { allowLocal: true });
  return {
    take: (ref: GitRef, keepFile?: string) => {
      const dir = local.get(ref.repoUrl);
      if (!dir) throw new Error(`no local repository for ${ref.repoUrl}`);
      return inner.take({ ...ref, repoUrl: `file://${dir}` }, keepFile);
    },
  };
}

let solutionUrl: string;
let challengeUrl: string;

function locator(module: string, repoUrl = solutionUrl): SubmissionLocator {
  return { git: { repoUrl, commit: newCommit(repoUrl) }, params: { module } };
}

/** A market on a challenge snapshotted from `repoUrl`. */
async function makeMarket(repoUrl: string, verifierId: string) {
  const creator = await makeTrader(`creator-${crypto.randomUUID().slice(0, 8)}`);
  const { challenge } = await createChallenge({
    title: 'Collatz',
    locator: {
      git: { repoUrl, commit: newCommit(repoUrl) },
      params: { module: 'Challenge', theorem: 'Challenge.main' },
    },
    verifierId,
    createdBy: creator.id,
  });
  return (
    await createMarket({
      challengeId: challenge.id,
      verifierId,
      creatorId: creator.id,
      dueAt: new Date(Date.now() + 30 * 86_400_000),
    })
  ).marketId;
}

async function row(id: string) {
  const [r] = await db.select().from(submissions).where(eq(submissions.id, id));
  return r;
}

/** Ticks against the real runner until the submission has a final status. */
async function settle(verification: Verification, id: string) {
  const deadline = Date.now() + VERDICT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await verification.tick();
    const r = await row(id);
    if (FINAL.has(r.status)) return r;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`submission ${id} had no verdict after ${VERDICT_TIMEOUT_MS} ms`);
}

async function submit(module: string) {
  return (await createSubmission({ marketId, accountId, locator: locator(module) })).submission;
}

describe.skipIf(!configured)('F-005 against a real runner (docker, verifiers/fake)', () => {
  let previous: Snapshotter;
  let verifierId: string;

  beforeAll(() => {
    work = mkdtempSync(path.join(tmpdir(), 'runner-test-repos-'));
    challengeUrl = makeRepo('challenge', 'Challenge.lean', 'theorem Challenge.main : True := sorry\n');
    solutionUrl = makeRepo('solution', 'Solution.lean', 'theorem Challenge.main : True := trivial\n');
    previous = getSnapshotter();
    setSnapshotter(localSnapshotter());
  });

  beforeEach(async () => {
    await resetDatabase();
    const verifier = await makeVerifier();
    verifierId = verifier.id;
    // The locally built test verifier, by image id: the runner runs exactly this.
    await db.update(verifiers).set({ image: IMAGE! }).where(eq(verifiers.id, verifier.id));
    accountId = (await makeTrader('prover')).id;
    marketId = await makeMarket(challengeUrl, verifierId);
  });

  afterAll(async () => {
    setSnapshotter(previous);
    rmSync(work, { recursive: true, force: true });
    await closePool();
  });

  it('reads the limits from the runner rather than assuming them', async () => {
    const limits = await runner().limits();
    expect(limits.vcpus).toBeGreaterThan(0);
    expect(limits.memoryGb).toBeGreaterThan(0);
    expect(limits.maxConcurrentRuns).toBeGreaterThan(0);
  });

  it('a passing proof passes twice and resolves the market YES', async () => {
    const h = setup();
    const s = await submit('Pass');
    const done = await settle(h.verification, s.id);
    expect(done.status).toBe('passed');
    expect(done.attempts).toBe(2);
    const evidence = await findEvidence(s.id);
    expect(evidence?.runs).toHaveLength(2);
    const [market] = await db.select().from(markets).where(eq(markets.id, marketId));
    expect(market.status).toBe('resolved');
    expect(h.alarms.raised).toEqual([]);
  });

  it('a wrong proof is rejected with the verifier’s reason', async () => {
    const h = setup();
    const s = await submit('Reject');
    const done = await settle(h.verification, s.id);
    expect(done).toMatchObject({ status: 'rejected', reason: 'statement_mismatch' });
    const [market] = await db.select().from(markets).where(eq(markets.id, marketId));
    expect(market.status).toBe('open');
  });

  it.each(['Crash', 'NoVerdict', 'Garbage'])('a verifier that fails (%s) gives couldnt_finish', async (module) => {
    const h = setup();
    const s = await submit(module);
    const done = await settle(h.verification, s.id);
    expect(done.status).toBe('couldnt_finish');
    expect(h.alarms.raised).toEqual([]);
  });

  it('sources that changed since submission give couldnt_finish / tampered', async () => {
    const h = setup();
    const s = await submit('Tampered');
    const done = await settle(h.verification, s.id);
    expect(done).toMatchObject({ status: 'couldnt_finish', reason: 'tampered' });
  });

  it('F-005-AC7 the same idempotency key returns the same run; another job under it is refused', async () => {
    const [verifier] = await db.select().from(verifiers);
    const [challenge] = await db.select().from(challenges);
    const sub = locator('Reject');
    const { snapshot } = await getSnapshotter().take(sub.git);
    const job = jobOf({ ...snapshot, params: sub.params }, challenge, verifier);
    const key = `test-${crypto.randomUUID()}`;
    const first = await runner().startRun(job, key);
    const again = await runner().startRun(job, key);
    expect(again.id).toBe(first.id);
    const other = { ...job, submission: { ...job.submission, module: 'Pass' } };
    const error = await runner()
      .startRun(other, key)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunnerRefusedError);
    expect((error as RunnerRefusedError).code).toBe('idempotency_key_mismatch');
  });

  it('F-005-AC9 a submission runs from the snapshots after both repositories are deleted', async () => {
    const h = setup();
    const gone = makeRepo('deleted-challenge', 'Challenge.lean', 'theorem Challenge.main : True := sorry\n');
    const goneSolution = makeRepo('deleted-solution', 'Solution.lean', 'theorem Challenge.main : True := trivial\n');
    marketId = await makeMarket(gone, verifierId);
    const s = (await createSubmission({ marketId, accountId, locator: locator('Pass', goneSolution) })).submission;
    rmSync(local.get(gone)!, { recursive: true, force: true });
    rmSync(local.get(goneSolution)!, { recursive: true, force: true });

    const done = await settle(h.verification, s.id);
    // Passed means two runs, on two machines, from the same snapshots.
    expect(done).toMatchObject({ status: 'passed', attempts: 2 });
    const evidence = await findEvidence(s.id);
    expect(evidence?.job.submission.snapshot).toEqual({
      commit: s.commit,
      sha256: s.sha256,
      bundleSha256: s.bundleSha256,
    });
    expect(h.alarms.raised).toEqual([]);
  });

  it('a wrong key is refused as unauthorized, never retried', async () => {
    const error = await runner('wrong-key-wrong-key-wrong-key-wrong-key')
      .limits()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunnerRefusedError);
    expect((error as RunnerRefusedError).code).toBe('unauthorized');
  });
});
