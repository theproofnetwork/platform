/**
 * F-005 Verification, against a real Postgres and a fake runner
 * (`tests/fake-runner.ts`): the acceptance criteria F-005-AC1 to AC8.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { markets, outcomes, submissions, verificationEvidence } from '@/db/schema';
import type { SubmissionLocator } from '@/lib/locators';
import { createMarket } from '@/server/engine';
import { createSubmission } from '@/server/submissions';
import { MemoryAlarms } from '@/server/verification/alarms';
import { Budget } from '@/server/verification/budget';
import { Verification } from '@/server/verification/service';
import { findEvidence } from '@/server/views';
import { always, couldntFinish, FakeRunner, passed, rejected, type ScriptedOutcome } from '../fake-runner';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const NOW = new Date(Date.UTC(2026, 10, 21, 12));

let marketId: string;
let accountId: string;

beforeEach(async () => {
  await resetDatabase();
  const challenge = await makeChallenge('collatz');
  const verifier = await makeVerifier();
  const creator = await makeTrader('creator');
  const trader = await makeTrader('prover');
  accountId = trader.id;
  const market = await createMarket({
    challengeId: challenge.id,
    verifierId: verifier.id,
    creatorId: creator.id,
    dueAt: new Date(Date.now() + 30 * 86_400_000),
  });
  marketId = market.marketId;
});

afterAll(closePool);

function locator(n: number): SubmissionLocator {
  return {
    git: {
      repoUrl: 'https://github.com/example/solution',
      commit: String(n).padStart(40, '0'),
    },
    params: { module: 'Solution' },
  };
}

async function submit(n: number) {
  return createSubmission({ marketId, accountId, locator: locator(n) });
}

function setup(script: (i: number) => ScriptedOutcome, options: { budgetCents?: number; runner?: FakeRunner } = {}) {
  const runner = options.runner ?? new FakeRunner(script);
  const alarms = new MemoryAlarms();
  const budget = new Budget(db, options.budgetCents ?? 1_000_000, () => NOW);
  const verification = new Verification({ db, runner, budget, alarms, now: () => NOW });
  return { runner, alarms, budget, verification };
}

/** Ticks until a tick neither ends nor sends a run. */
async function drain(verification: Verification, maxTicks = 50): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    const { ended, sent } = await verification.tick();
    if (ended === 0 && sent === 0) return;
  }
  throw new Error(`still busy after ${maxTicks} ticks`);
}

async function row(id: string) {
  const [r] = await db.select().from(submissions).where(eq(submissions.id, id));
  return r;
}

describe('F-005-AC1: order of submission', () => {
  it('F-005-AC1 sends submissions to the runner in the order they were submitted', async () => {
    const h = setup(always(rejected));
    const ids = [];
    for (const n of [3, 1, 2]) ids.push((await submit(n)).submission.id);
    await drain(h.verification);
    expect(h.runner.created.map((r) => r.key)).toEqual(ids.map((id) => `${id}:1`));
  });

  it('F-005-AC1 keeps the order when the budget allows one run at a time', async () => {
    const h = setup(always(rejected), { budgetCents: 199 }); // one 100-cent reservation at a time
    const ids = [];
    for (const n of [1, 2, 3]) ids.push((await submit(n)).submission.id);
    expect((await h.verification.tick()).sent).toBe(1);
    await drain(h.verification);
    expect(h.runner.created.map((r) => r.key.split(':')[0])).toEqual(ids);
  });

  it('F-005-AC1 puts the confirming second run of an earlier submission before later submissions', async () => {
    const h = setup((i) => (i <= 1 ? passed : rejected), { budgetCents: 199 });
    const first = (await submit(1)).submission;
    const second = (await submit(2)).submission;
    await drain(h.verification);
    expect(h.runner.created.map((r) => r.key)).toEqual([`${first.id}:1`, `${first.id}:2`, `${second.id}:1`]);
  });
});

describe('F-005-AC2: reuse', () => {
  it.each([
    ['passed', passed],
    ['rejected', rejected],
  ])('F-005-AC2 reuses a stored %s verdict without a new run', async (verdict, outcome) => {
    const h = setup(always(outcome));
    const first = await submit(1);
    await drain(h.verification);
    const runs = h.runner.created.length;
    const again = await submit(1);
    expect(again.created).toBe(false);
    expect(again.submission).toMatchObject({ id: first.submission.id, status: verdict });
    await drain(h.verification);
    expect(h.runner.created).toHaveLength(runs);
  });

  it('F-005-AC2 starts a new run after couldnt_finish', async () => {
    const h = setup(always(couldntFinish));
    await submit(1);
    await drain(h.verification);
    const again = await submit(1);
    expect(again.created).toBe(true);
    expect(again.submission.status).toBe('queued');
    await drain(h.verification);
    expect(h.runner.created).toHaveLength(2);
  });
});

describe('F-005-AC3: monthly budget', () => {
  it('F-005-AC3 waits when the budget is used up and sends once budget is available again', async () => {
    const h = setup(always(rejected), { budgetCents: 110 });
    h.runner.autoFinish = false;
    await submit(1);
    await h.verification.tick();
    const waiting = (await submit(2)).submission;
    expect((await h.verification.tick()).sent).toBe(0);
    expect((await row(waiting.id)).status).toBe('queued');

    // The first run ends and costs 10 of the 100 reserved: 10 + 100 fits into 110.
    h.runner.finish('run-0');
    await h.verification.tick();
    expect(h.runner.created).toHaveLength(2);
    expect(await h.budget.usedThisMonth()).toBe(110);
  });

  it('F-005-AC3 never spends more than the budget, also across a restart', async () => {
    const runner = new FakeRunner(always(rejected), { autoFinish: false });
    const before = setup(always(rejected), { runner, budgetCents: 250 });
    for (const n of [1, 2, 3]) await submit(n);
    expect((await before.verification.tick()).sent).toBe(2); // 2 × 100 reserved; the third doesn't fit

    const after = setup(always(rejected), { runner, budgetCents: 250 });
    await after.verification.recover();
    expect((await after.verification.tick()).sent).toBe(0);
    expect(await after.budget.usedThisMonth()).toBe(200);

    runner.finish('run-0');
    runner.finish('run-1');
    runner.autoFinish = true;
    await drain(after.verification);
    expect(await after.budget.usedThisMonth()).toBe(30); // three runs at 10
  });
});

describe('F-005-AC4: infrastructure errors', () => {
  it('F-005-AC4 retries automatically and reports no verdict until a run finishes', async () => {
    const h = setup((i) => (i === 0 ? 'infrastructure_error' : rejected));
    const { id } = (await submit(1)).submission;
    await h.verification.tick(); // sent
    await h.verification.tick(); // infrastructure_error: back in the queue, sent again
    const meanwhile = await row(id);
    expect(meanwhile).toMatchObject({ status: 'verifying', reason: null, decidedAt: null, infraFailures: 1 });
    await drain(h.verification);
    expect((await row(id)).status).toBe('rejected');
    expect(h.alarms.raised).toEqual([]);
  });

  it('F-005-AC4 stalls after the third retry and alarms the operators', async () => {
    const h = setup(always('infrastructure_error'));
    const { id } = (await submit(1)).submission;
    await drain(h.verification);
    expect(h.runner.created).toHaveLength(4); // the first run and 3 retries
    expect(await row(id)).toMatchObject({ status: 'stalled', stalledReason: 'retries_exhausted', reason: null });
    expect(h.alarms.raised.map((a) => a.kind)).toEqual(['retries_exhausted']);
    // Each failed attempt is charged what it reported (3 cents), not its reservation.
    expect(await h.budget.usedThisMonth()).toBe(12);
  });

  it('F-005-AC4 a stalled submission holds its market open past the due date', async () => {
    const h = setup(always('infrastructure_error'));
    await submit(1);
    await drain(h.verification);
    const { settleDue } = await import('@/server/verification/outcome');
    expect(await settleDue(null, db, new Date(Date.now() + 60 * 86_400_000))).toEqual([]);
  });

  it('F-005-AC4 treats an unreachable runner as "try later", not as a failure', async () => {
    const h = setup(always(rejected));
    const { id } = (await submit(1)).submission;
    h.runner.unavailable = true;
    expect((await h.verification.tick()).sent).toBe(0);
    expect(await row(id)).toMatchObject({ status: 'queued', attempts: 0, infraFailures: 0 });
    h.runner.unavailable = false;
    await drain(h.verification);
    expect(h.runner.created.map((r) => r.key)).toEqual([`${id}:1`]);
  });

  it('F-005-AC4 alarms when the runner refuses the platform, and sends nothing', async () => {
    const h = setup(always(rejected));
    const { id } = (await submit(1)).submission;
    h.runner.refused = true;
    await h.verification.tick();
    expect(h.alarms.raised.map((a) => a.kind)).toEqual(['runner_refused']);
    expect((await row(id)).status).toBe('queued');
  });
});

describe('F-005-AC5: a pass needs two agreeing runs on different machines', () => {
  it('F-005-AC5 reports a pass only after two runs on different machines both pass, and resolves the market', async () => {
    const h = setup(always(passed));
    const { id } = (await submit(1)).submission;
    await h.verification.tick();
    await h.verification.tick(); // the first run passed; the second is sent
    expect((await row(id)).status).toBe('verifying');
    expect((await row(id)).decidedAt).toBeNull();
    await drain(h.verification);
    expect((await row(id)).status).toBe('passed');
    const evidence = await findEvidence(id);
    expect(new Set(evidence!.runs.map((r) => r.machineId)).size).toBe(2);
    const [market] = await db.select().from(markets).where(eq(markets.id, marketId));
    expect(market).toMatchObject({ status: 'resolved', resolvedSubmissionId: id });
  });

  it('F-005-AC5 ends as couldnt_finish / runs_disagree with an alarm when the second run disagrees', async () => {
    const h = setup((i) => (i === 0 ? passed : rejected));
    const { id } = (await submit(1)).submission;
    await drain(h.verification);
    expect(await row(id)).toMatchObject({ status: 'couldnt_finish', reason: 'runs_disagree' });
    expect(h.alarms.raised.map((a) => a.kind)).toEqual(['runs_disagree']);
    const [market] = await db.select().from(markets).where(eq(markets.id, marketId));
    expect(market.status).toBe('open');
  });

  it('F-005-AC5 does not count a second run on the same machine', async () => {
    const h = setup((i) => (i < 2 ? { verdict: 'passed', machineId: 'same' } : passed));
    const { id } = (await submit(1)).submission;
    await drain(h.verification);
    expect(h.runner.created).toHaveLength(3);
    expect((await row(id)).status).toBe('passed');
  });

  it.each([
    ['rejected', rejected],
    ['couldnt_finish', couldntFinish],
  ])('F-005-AC5 %s is final after one run', async (verdict, outcome) => {
    const h = setup(always(outcome));
    const { id } = (await submit(1)).submission;
    await drain(h.verification);
    expect(h.runner.created).toHaveLength(1);
    expect((await row(id)).status).toBe(verdict);
  });
});

describe('F-005-AC6: evidence', () => {
  it('F-005-AC6 publishes every verdict at a permanent URL with the runner’s results of every run', async () => {
    const h = setup(always(passed));
    const { id } = (await submit(1)).submission;
    await drain(h.verification);
    const decided = await row(id);
    expect(decided.evidenceUrl).toBe(`http://test.local/api/v1/submissions/${id}/evidence`);

    const evidence = (await findEvidence(id))!;
    expect(evidence).toMatchObject({
      submissionId: id,
      verdict: 'passed',
      job: {
        submission: { params: { module: 'Solution' }, snapshot: h.runner.created[0].job.submission.snapshot },
        verifier: h.runner.created[0].job.verifier,
      },
    });
    expect(evidence.runs).toHaveLength(2);
    for (const run of evidence.runs) {
      expect(run.logs['check.log']).toContain(run.machineId);
      expect(run.hashes.submission).toMatch(/^[0-9a-f]{64}$/);
      expect(run.versions.lean).toBe('v4.34.0');
      expect(run.rerun).toContain('docker run');
    }
  });

  it('F-005-AC6 the evidence is written once and never replaced', async () => {
    const h = setup(always(rejected));
    const { id } = (await submit(1)).submission;
    await drain(h.verification);
    await expect(
      db.insert(verificationEvidence).values({
        submissionId: id,
        verdict: 'passed',
        reason: 'ok',
        message: 'forged',
        runs: [],
        decidedAt: NOW,
      }),
    ).rejects.toThrow();
    expect((await findEvidence(id))!.verdict).toBe('rejected');
  });

  it('F-005-AC6 there is no evidence before the verdict', async () => {
    const { id } = (await submit(1)).submission;
    expect(await findEvidence(id)).toBeNull();
  });
});

describe('F-005-AC7: recovery after a restart', () => {
  it('F-005-AC7 sends interrupted runs again with the same key and picks up runs still in progress', async () => {
    const runner = new FakeRunner(always(rejected), { autoFinish: false });
    const before = setup(always(rejected), { runner });
    const earlier = (await submit(1)).submission;
    const { id } = (await submit(2)).submission;
    await before.verification.tick();
    expect(runner.created).toHaveLength(2);

    // The platform crashes and starts again with the same database.
    const after = setup(always(rejected), { runner });
    expect(await after.verification.recover()).toBe(2);
    expect(runner.requests).toEqual([`${earlier.id}:1`, `${id}:1`, `${earlier.id}:1`, `${id}:1`]);
    expect(runner.created).toHaveLength(2); // picked up, not started twice
    expect(await row(id)).toMatchObject({ status: 'verifying', infraFailures: 0, attempts: 1 });

    runner.finish('run-0');
    runner.finish('run-1');
    await drain(after.verification);
    expect((await row(id)).status).toBe('rejected');
    expect(runner.created).toHaveLength(2);
  });

  it('F-005-AC7 also picks up a run whose id was never stored (a crash right after sending)', async () => {
    const runner = new FakeRunner(always(rejected), { autoFinish: false });
    const before = setup(always(rejected), { runner });
    const { id } = (await submit(1)).submission;
    await before.verification.tick();
    const current = (await row(id)).currentRun!;
    await db
      .update(submissions)
      .set({
        currentRun: {
          attempt: current.attempt,
          idempotencyKey: current.idempotencyKey,
          reservation: current.reservation,
        },
      })
      .where(eq(submissions.id, id));

    const after = setup(always(rejected), { runner });
    await after.verification.recover();
    expect((await row(id)).currentRun?.runId).toBe('run-0');
    expect(runner.created).toHaveLength(1);
  });

  it('F-005-AC7 keeps the place in the queue', async () => {
    const runner = new FakeRunner(always(rejected), { autoFinish: false });
    const before = setup(always(rejected), { runner, budgetCents: 110 });
    const first = (await submit(1)).submission;
    const second = (await submit(2)).submission;
    await before.verification.tick(); // only the first fits

    const after = setup(always(rejected), { runner, budgetCents: 110 });
    await after.verification.recover();
    runner.autoFinish = true;
    await drain(after.verification);
    expect(runner.created.map((r) => r.key)).toEqual([`${first.id}:1`, `${second.id}:1`]);
  });
});

describe('F-005-AC8: jobs are validated against the runner’s job schema', () => {
  const invalid: Array<[string, SubmissionLocator]> = [
    ['an http repository', { ...locator(1), git: { ...locator(1).git, repoUrl: 'http://github.com/x/y' } }],
    ['shell characters in a module name', { ...locator(1), params: { module: 'Solution;rm -rf /' } }],
    ['a short commit id', { ...locator(1), git: { ...locator(1).git, commit: 'abc123' } }],
    [
      'a query string in the repository URL',
      { ...locator(1), git: { ...locator(1).git, repoUrl: 'https://github.com/x/y?ref=1' } },
    ],
  ];

  it.each(invalid)('F-005-AC8 refuses %s before it is queued', async (_name, bad) => {
    await expect(createSubmission({ marketId, accountId, locator: bad })).rejects.toMatchObject({
      code: 'invalid_job',
      status: 422,
    });
    expect(await db.select().from(submissions)).toEqual([]);
  });
});

describe('Outcome: NO when nothing is proved by the due date', () => {
  /** Moves the market's due date into the past, as if time had run out. */
  async function expire() {
    await db
      .update(markets)
      .set({ dueAt: new Date(Date.now() - 60_000) })
      .where(eq(markets.id, marketId));
  }
  async function market() {
    const [m] = await db.select().from(markets).where(eq(markets.id, marketId));
    return m;
  }
  function live(script: (i: number) => ScriptedOutcome) {
    const runner = new FakeRunner(script);
    const verification = new Verification({
      db,
      runner,
      budget: new Budget(db, 1_000_000),
      alarms: new MemoryAlarms(),
    });
    return { runner, verification };
  }

  it('resolves NO on the worker’s next tick when nobody submitted a proof', async () => {
    const { verification } = live(always(rejected));
    expect((await verification.tick()).settled).toBe(0);
    expect((await market()).status).toBe('open');
    await expire();
    expect((await verification.tick()).settled).toBe(1);
    const m = await market();
    expect(m).toMatchObject({ status: 'resolved', resolvedSubmissionId: null });
    const [won] = await db.select().from(outcomes).where(eq(outcomes.id, m.resolvedOutcomeId!));
    expect(won.label).toBe('no');
  });

  it('resolves NO when every submission made in time was rejected', async () => {
    const { verification } = live(always(rejected));
    await submit(1);
    await drain(verification);
    expect((await market()).status).toBe('open'); // rejected, but there is still time
    await expire();
    expect((await verification.tick()).settled).toBe(1);
    expect((await market()).resolvedSubmissionId).toBeNull();
  });

  it('waits for a submission made in time before resolving NO', async () => {
    const { verification } = live(always(rejected));
    await submit(1);
    await expire();
    expect((await market()).status).toBe('open'); // closed: past due, a verdict still to come
    await drain(verification);
    expect((await market()).status).toBe('resolved');
    expect((await market()).resolvedSubmissionId).toBeNull();
  });
});
