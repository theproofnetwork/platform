/** F-005 Verification: the acceptance criteria, against a fake runner. */
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostgresBudget } from '../src/budget-postgres.ts';
import { MIGRATIONS_FOLDER } from '../src/db/migrations.ts';
import { InvalidJobError } from '../src/job.ts';
import { couldntFinish, drain, FakeRunner, harness, passed, rejected, runnerJob, type Outcome } from './f005-helpers.ts';

// Starting PGlite (Postgres in WebAssembly) can take several seconds while other test files run.
vi.setConfig({ testTimeout: 30_000 });

const clients: PGlite[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

async function database() {
  const client = new PGlite();
  clients.push(client);
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return db;
}

const always = (outcome: Outcome) => () => outcome;

describe('F-005-AC1: order of submission', () => {
  it('sends submissions to the runner in the order they were submitted', async () => {
    const h = harness(always(rejected));
    const ids = [];
    for (const n of [3, 1, 2]) ids.push((await h.service.submit(runnerJob(n))).id);
    await drain(h.service);
    expect(h.runner.created.map((r) => r.key)).toEqual(ids.map((id) => `${id}:1`));
  });

  it('keeps the order when the budget allows only one run at a time', async () => {
    const h = harness(always(rejected), { budgetCents: 199 }); // one 100-cent reservation at a time
    const ids = [];
    for (const n of [1, 2, 3]) ids.push((await h.service.submit(runnerJob(n))).id);
    expect((await h.service.tick()).sent).toBe(1);
    await drain(h.service);
    expect(h.runner.created.map((r) => r.key.split(':')[0])).toEqual(ids);
  });

  it('puts the confirming second run of an earlier submission before later submissions', async () => {
    const h = harness((i) => (i === 0 || i === 1 ? passed : rejected), { budgetCents: 199 });
    const first = await h.service.submit(runnerJob(1));
    const second = await h.service.submit(runnerJob(2));
    await drain(h.service);
    expect(h.runner.created.map((r) => r.key)).toEqual([`${first.id}:1`, `${first.id}:2`, `${second.id}:1`]);
  });
});

describe('F-005-AC2: reuse', () => {
  it.each([
    ['passed', passed],
    ['rejected', rejected],
  ])('reuses a stored %s verdict without a new run', async (verdict, outcome) => {
    const h = harness(always(outcome));
    const first = await h.service.submit(runnerJob());
    await drain(h.service);
    const runs = h.runner.created.length;
    const again = await h.service.submit(runnerJob());
    expect(again).toMatchObject({ status: 'done', reusedFrom: first.id, result: { verdict } });
    await drain(h.service);
    expect(h.runner.created).toHaveLength(runs);
  });

  it('starts a new run after couldnt_finish', async () => {
    const h = harness(always(couldntFinish));
    await h.service.submit(runnerJob());
    await drain(h.service);
    const again = await h.service.submit(runnerJob());
    expect(again.status).toBe('queued');
    await drain(h.service);
    expect(h.runner.created).toHaveLength(2);
  });
});

describe('F-005-AC3: monthly budget', () => {
  it('waits when the budget is used up and sends once budget is available again', async () => {
    const h = harness(always(rejected), { budgetCents: 110 });
    await h.service.submit(runnerJob(1));
    h.runner.autoFinish = false;
    await h.service.tick();
    const waiting = await h.service.submit(runnerJob(2));
    expect((await h.service.tick()).sent).toBe(0);
    expect((await h.service.get(waiting.id))?.status).toBe('queued');

    // The first run ends and costs 10 of the 100 reserved: 10 + 100 fits into 110.
    h.runner.finish('run-0');
    await h.service.tick();
    expect(h.runner.created).toHaveLength(2);
  });

  it('never spends more than the budget, also across a restart', async () => {
    const db = await database();
    const now = () => Date.UTC(2026, 10, 21);
    const runner = new FakeRunner(always(rejected), { autoFinish: false });
    const before = harness(always(rejected), { runner, budget: new PostgresBudget(db, 250, now) });
    for (const n of [1, 2, 3]) await before.service.submit(runnerJob(n));
    expect((await before.service.tick()).sent).toBe(2); // 2 × 100 reserved, the third doesn't fit

    const budget = new PostgresBudget(db, 250, now);
    const after = harness(always(rejected), { runner, budget, store: before.store });
    expect((await after.service.tick()).sent).toBe(0);
    expect(await budget.usedThisMonth()).toBe(200);
  });
});

describe('F-005-AC4: infrastructure errors', () => {
  it('retries automatically and reports no verdict until a run finishes', async () => {
    const h = harness((i) => (i === 0 ? 'infrastructure_error' : rejected));
    const { id } = await h.service.submit(runnerJob());
    await h.service.tick(); // sent
    await h.service.tick(); // infrastructure_error, back in the queue, sent again
    const meanwhile = await h.service.get(id);
    expect(meanwhile?.result).toBeUndefined();
    expect(meanwhile?.status).toBe('running');
    await drain(h.service);
    expect((await h.service.get(id))?.result?.verdict).toBe('rejected');
    expect(h.alarms.raised).toEqual([]);
  });

  it('stalls after the third retry and alarms the operators', async () => {
    const h = harness(always('infrastructure_error'));
    const { id } = await h.service.submit(runnerJob());
    await drain(h.service);
    expect(h.runner.created).toHaveLength(4); // the first run and 3 retries
    expect(await h.service.get(id)).toMatchObject({ status: 'stalled', stalledReason: 'retries_exhausted' });
    expect((await h.service.get(id))?.result).toBeUndefined();
    expect(h.alarms.raised.map((a) => a.kind)).toEqual(['retries_exhausted']);
  });

  it('treats an unreachable runner as "try later", not as a failure of the submission', async () => {
    const h = harness(always(rejected));
    const { id } = await h.service.submit(runnerJob());
    h.runner.unavailable = true;
    expect((await h.service.tick()).sent).toBe(0);
    expect(await h.store.get(id)).toMatchObject({ status: 'queued', attempts: 0, infraFailures: 0 });
    h.runner.unavailable = false;
    await drain(h.service);
    expect(h.runner.created.map((r) => r.key)).toEqual([`${id}:1`]);
  });

  it('stalls with an alarm when the runner refuses the platform', async () => {
    const h = harness(always(rejected));
    const { id } = await h.service.submit(runnerJob());
    h.runner.refused = true;
    await h.service.tick();
    expect(h.alarms.raised.map((a) => a.kind)).toEqual(['runner_refused']);
    expect((await h.service.get(id))?.status).toBe('queued');
  });
});

describe('F-005-AC5: a pass needs two agreeing runs on different machines', () => {
  it('reports a pass only after two runs on different machines both pass', async () => {
    const h = harness(always(passed));
    const { id } = await h.service.submit(runnerJob());
    await h.service.tick();
    await h.service.tick(); // the first run passed, the second is sent
    expect((await h.service.get(id))?.result).toBeUndefined();
    await drain(h.service);
    expect((await h.service.get(id))?.result?.verdict).toBe('passed');
    const machines = h.evidence.records.get((await h.service.get(id))!.result!.evidenceUrl)!.runs.map((r) => r.machineId);
    expect(new Set(machines).size).toBe(2);
  });

  it('ends as couldnt_finish / runs_disagree with an alarm when the second run disagrees', async () => {
    const h = harness((i) => (i === 0 ? passed : rejected));
    const { id } = await h.service.submit(runnerJob());
    await drain(h.service);
    expect((await h.service.get(id))?.result).toMatchObject({ verdict: 'couldnt_finish', reason: 'runs_disagree' });
    expect(h.alarms.raised.map((a) => a.kind)).toEqual(['runs_disagree']);
  });

  it('doesn\'t count a second run on the same machine', async () => {
    const h = harness((i) => (i < 2 ? { verdict: 'passed', machineId: 'same' } : passed));
    const { id } = await h.service.submit(runnerJob());
    await drain(h.service);
    expect(h.runner.created).toHaveLength(3);
    expect((await h.service.get(id))?.result?.verdict).toBe('passed');
  });

  it.each([
    ['rejected', rejected],
    ['couldnt_finish', couldntFinish],
  ])('%s is final after one run', async (verdict, outcome) => {
    const h = harness(always(outcome));
    const { id } = await h.service.submit(runnerJob());
    await drain(h.service);
    expect(h.runner.created).toHaveLength(1);
    expect((await h.service.get(id))?.result?.verdict).toBe(verdict);
  });
});

describe('F-005-AC6: evidence', () => {
  it('publishes every verdict at a permanent URL with the runner\'s results of every run', async () => {
    const h = harness(always(passed));
    const { id } = await h.service.submit(runnerJob());
    await drain(h.service);
    const result = (await h.service.get(id))!.result!;
    expect(result.evidenceUrl).toBe(`memory://evidence/${id}`);
    const record = h.evidence.records.get(result.evidenceUrl)!;
    expect(record.runs).toHaveLength(2);
    for (const run of record.runs) {
      expect(run.logs['check.log']).toContain(run.machineId);
      expect(run.hashes.solution).toMatch(/^[0-9a-f]{64}$/);
      expect(run.versions.lean).toBe('v4.34.0');
      expect(run.rerun).toContain('docker run');
    }
    expect(h.decided).toEqual([{ id, job: runnerJob(), submittedAt: expect.any(Number), result }]);
  });
});

describe('F-005-AC7: recovery after a restart', () => {
  it('sends interrupted runs again with the same idempotency key and picks up the run still in progress', async () => {
    const runner = new FakeRunner(always(rejected), { autoFinish: false });
    const before = harness(always(rejected), { runner });
    const earlier = await before.service.submit(runnerJob(1));
    const { id } = await before.service.submit(runnerJob(2));
    await before.service.tick();
    expect(runner.created).toHaveLength(2);

    // The platform crashes and starts again with the same database.
    const after = harness(always(rejected), { runner, store: before.store });
    expect(await after.service.recover()).toBe(2);
    expect(runner.requests).toEqual([`${earlier.id}:1`, `${id}:1`, `${earlier.id}:1`, `${id}:1`]);
    expect(runner.created).toHaveLength(2); // picked up, not started twice
    expect(await after.store.get(id)).toMatchObject({ status: 'running', infraFailures: 0, attempts: 1 });

    runner.finish('run-0');
    runner.finish('run-1');
    await drain(after.service);
    expect((await after.service.get(id))?.result?.verdict).toBe('rejected');
    expect(runner.created).toHaveLength(2);
  });

  it('also picks up a run whose id was never stored (crash right after sending)', async () => {
    const runner = new FakeRunner(always(rejected), { autoFinish: false });
    const before = harness(always(rejected), { runner });
    const { id } = await before.service.submit(runnerJob());
    await before.service.tick();
    const record = (await before.store.get(id))!;
    delete record.currentRun!.runId;
    await before.store.update(record);

    const after = harness(always(rejected), { runner, store: before.store });
    await after.service.recover();
    expect((await after.store.get(id))?.currentRun?.runId).toBe('run-0');
    expect(runner.created).toHaveLength(1);
  });
});

describe('F-005-AC8: jobs are validated against the runner\'s job schema', () => {
  const invalid: Array<[string, (job: ReturnType<typeof runnerJob>) => unknown]> = [
    ['an http repository', (j) => ({ ...j, submission: { ...j.submission, git: { ...j.submission.git, repoUrl: 'http://github.com/x/y' } } })],
    ['an image pinned by tag', (j) => ({ ...j, verifier: { ...j.verifier, image: 'ghcr.io/x/lean:latest' } })],
    ['a missing verifier folder', (j) => ({ ...j, verifier: { git: j.verifier.git, image: j.verifier.image } })],
    ['an unknown field', (j) => ({ ...j, extra: true })],
    ['shell characters in a module name', (j) => ({ ...j, submission: { ...j.submission, module: 'Solution;rm -rf /' } })],
    ['a short commit id', (j) => ({ ...j, submission: { ...j.submission, git: { ...j.submission.git, commit: 'abc123' } } })],
    ['not an object at all', () => 'job'],
  ];

  it.each(invalid)('refuses %s before it is queued', async (_name, mutate) => {
    const h = harness(always(rejected));
    await expect(h.service.submit(mutate(runnerJob()))).rejects.toBeInstanceOf(InvalidJobError);
    expect(await h.store.listByStatus('queued')).toEqual([]);
  });

  it('accepts a job that matches the schema', async () => {
    const h = harness(always(rejected));
    expect((await h.service.submit(runnerJob())).status).toBe('queued');
  });
});
