/**
 * F-005 Verification against a real runner (F-003), not the fake one: the
 * runner's HTTP API with `RUNNER_PROVIDER=docker` and the trusted test
 * verifier `verifiers/fake`, whose `check` is chosen by the submission's
 * module name (`Pass`, `Reject`, `Crash`, `Tampered`, …).
 *
 * Skipped unless a runner is configured. `npm run test:runner` builds the
 * verifier image, starts a local runner and runs this file; or by hand:
 *
 *   RUNNER_URL=http://127.0.0.1:8090 RUNNER_API_KEY=<key> \
 *   RUNNER_TEST_IMAGE=sha256:<local image id> npx vitest run tests/integration/verification-runner.test.ts
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges, markets, submissions, verifiers } from '@/db/schema';
import type { SubmissionLocator } from '@/lib/locators';
import { createMarket } from '@/server/engine';
import { createSubmission } from '@/server/submissions';
import { MemoryAlarms } from '@/server/verification/alarms';
import { Budget } from '@/server/verification/budget';
import { jobOf } from '@/server/verification/job';
import { HttpRunnerClient, RunnerRefusedError } from '@/server/verification/runner-client';
import { Verification } from '@/server/verification/service';
import { findEvidence } from '@/server/views';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const RUNNER_URL = process.env.RUNNER_URL;
const RUNNER_API_KEY = process.env.RUNNER_API_KEY;
const IMAGE = process.env.RUNNER_TEST_IMAGE;
const configured = Boolean(RUNNER_URL && RUNNER_API_KEY && IMAGE);

/** How long one submission may take to reach a verdict (both runs of a pass). */
const VERDICT_TIMEOUT_MS = 120_000;
const FINAL = new Set(['passed', 'rejected', 'couldnt_finish', 'stalled']);

let marketId: string;
let accountId: string;
let commit = 0;

function runner(apiKey = RUNNER_API_KEY!) {
  return new HttpRunnerClient({ baseUrl: RUNNER_URL!, apiKey });
}

function setup() {
  const alarms = new MemoryAlarms();
  const budget = new Budget(db, 1_000_000);
  const verification = new Verification({ db, runner: runner(), budget, alarms });
  return { alarms, verification };
}

/** A fresh commit each time, so no stored verdict is reused across tests. */
function locator(module: string): SubmissionLocator {
  commit++;
  return {
    git: {
      repoUrl: 'https://github.com/example/solution',
      commit: `${Date.now().toString(16)}${String(commit).padStart(8, '0')}`.padStart(40, '0'),
      sha256: '2'.repeat(64),
    },
    module,
  };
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
  beforeEach(async () => {
    await resetDatabase();
    const challenge = await makeChallenge('collatz');
    const verifier = await makeVerifier();
    // The locally built test verifier, by image id: the runner runs exactly this.
    await db.update(verifiers).set({ image: IMAGE! }).where(eq(verifiers.id, verifier.id));
    const creator = await makeTrader('creator');
    accountId = (await makeTrader('prover')).id;
    marketId = (
      await createMarket({
        challengeId: challenge.id,
        verifierId: verifier.id,
        creatorId: creator.id,
        dueAt: new Date(Date.now() + 30 * 86_400_000),
      })
    ).marketId;
  });

  afterAll(closePool);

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
    const job = jobOf({ ...sub.git, module: sub.module }, challenge, verifier);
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

  it('a wrong key is refused as unauthorized, never retried', async () => {
    const error = await runner('wrong-key-wrong-key-wrong-key-wrong-key')
      .limits()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunnerRefusedError);
    expect((error as RunnerRefusedError).code).toBe('unauthorized');
  });
});
