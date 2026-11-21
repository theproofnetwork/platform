import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FakeProvider } from '../../src/runner/adapters/fake.ts';
import { MonthlyBudget } from '../../src/runner/budget.ts';
import { MACHINE } from '../../src/runner/contract.ts';
import { makeJob, pass, reject, setup } from './helpers.ts';

describe('F-003 service basics', () => {
  it('a pass is decided after two runs and published with evidence', async () => {
    const s = setup(pass);
    const { id } = await s.service.submit(makeJob());
    expect(await s.service.processQueue()).toBe(2);
    const view = await s.service.get(id);
    expect(view?.status).toBe('done');
    expect(view?.result).toMatchObject({ verdict: 'passed' });
    expect(s.evidence.records.get(view!.result!.evidenceUrl)?.runs).toHaveLength(2);
  });

  it('a rejection is final after one run', async () => {
    const s = setup(reject);
    const { id } = await s.service.submit(makeJob());
    expect(await s.service.processQueue()).toBe(1);
    expect((await s.service.get(id))?.result).toMatchObject({ verdict: 'rejected', reason: 'statement_mismatch' });
  });

  it('refuses invalid input', async () => {
    const s = setup(pass);
    await expect(s.service.submit({ challenge: 'nope' })).rejects.toThrow();
  });

  it('refuses a provider without VM isolation unless explicitly allowed', () => {
    expect(() => setup(pass, { provider: { isolation: 'none' } })).toThrow(/isolate/);
    expect(() => setup(pass, { provider: { isolation: 'none' }, config: { allowUnisolated: true } })).not.toThrow();
  });

  it('runs submissions strictly in order of submission', async () => {
    const jobA = makeJob({ submissionModule: 'A' });
    const jobB = makeJob({ submissionModule: 'B' });
    const s = setup(reject, { jobs: [jobA, jobB] });
    await s.service.submit(jobA);
    s.clock.advance(1);
    await s.service.submit(jobB);
    await s.service.processQueue();
    expect(s.provider.calls.filter((c) => c.step === 'check').map((c) => JSON.parse(c.jobJson).submission.module)).toEqual(['A', 'B']);
  });
});

describe('F-003-AC1, F-003-AC2, F-003-AC3: need the Lean verifier image (F-004)', () => {
  it.todo('F-003-AC1: a known-correct Lean proof passes; sorry, a disallowed axiom, a changed statement and a redefined definition are rejected');
  it.todo('F-003-AC2: every case in the attack test suite is rejected');
  it.todo('F-003-AC3: a hostile repository cannot reach the network, the platform or other runs');
});

describe('F-003-AC5', () => {
  it('a failure on our side is retried automatically, and the retry decides', async () => {
    const s = setup((i) => (i === 0 ? { kind: 'infrastructure', at: 'create' } : reject()));
    const { id } = await s.service.submit(makeJob());
    await s.service.processQueue();
    expect((await s.service.get(id))?.result).toMatchObject({ verdict: 'rejected' });
    expect(s.provider.created).toEqual(['fake-1']); // machine 0 never started
  });

  it('while a retry is pending, the submission is queued and shows no verdict', async () => {
    // The budget covers one run, so processing stops right after the failed attempt.
    const oneRun = new FakeProvider(reject).maxCost(MACHINE.timeLimitMs);
    const s = setup((i) => (i === 0 ? { kind: 'infrastructure', at: 'check' } : reject()), { budgetCents: oneRun });
    const { id } = await s.service.submit(makeJob());
    expect(await s.service.processQueue()).toBe(1);
    const view = await s.service.get(id);
    expect(view?.status).toBe('queued');
    expect(view?.result).toBeUndefined();
  });

  it('after 3 retries the submission stalls and the operators are alarmed', async () => {
    const s = setup(() => ({ kind: 'infrastructure', at: 'prepare' }));
    await s.service.submit(makeJob());
    expect(await s.service.processQueue()).toBe(4); // 1 attempt + 3 retries
    expect(s.alarms.raised.map((a) => a.kind)).toEqual(['retries_exhausted']);
  });
});

describe('F-003-AC6', () => {
  it('a pass needs two passing runs on two different machines', async () => {
    const s = setup(pass);
    const { id } = await s.service.submit(makeJob());
    await s.service.processQueue();
    const evidence = s.evidence.records.get((await s.service.get(id))!.result!.evidenceUrl)!;
    const machines = evidence.runs.map((r) => r.machineId);
    expect(machines).toHaveLength(2);
    expect(machines[0]).not.toBe(machines[1]);
  });

  it('when the second run disagrees, the result is couldnt_finish and an alarm is raised', async () => {
    const s = setup((i) => (i === 0 ? pass() : reject()));
    const { id } = await s.service.submit(makeJob());
    await s.service.processQueue();
    expect((await s.service.get(id))?.result).toMatchObject({ verdict: 'couldnt_finish', reason: 'runs_disagree' });
    expect(s.alarms.raised.map((a) => a.kind)).toEqual(['runs_disagree']);
  });

  it('no pass is reported after only the first run', async () => {
    const s = setup(pass, { budgetCents: new FakeProvider(pass).maxCost(MACHINE.timeLimitMs) });
    const { id } = await s.service.submit(makeJob());
    expect(await s.service.processQueue()).toBe(1); // the budget covers only one run
    expect(await s.service.get(id)).toMatchObject({ status: 'queued' });
    expect((await s.service.get(id))?.result).toBeUndefined();
  });
});

describe('F-003-AC7', () => {
  it('the evidence holds a re-run script with the pinned image, prepare with input, and check without network', async () => {
    const s = setup(reject);
    const job = makeJob();
    const { id } = await s.service.submit(job);
    await s.service.processQueue();
    const rerun = s.evidence.records.get((await s.service.get(id))!.result!.evidenceUrl)!.rerun;
    const lines = rerun.split('\n');
    expect(lines.find((l) => l.endsWith(`${job.verifier.image} prepare`))).toContain('/in:ro');
    const check = lines.find((l) => l.endsWith(`${job.verifier.image} check`));
    expect(check).toContain('--network none');
    expect(check).toContain('/work:ro');
  });

  it.todo('running the published script reproduces the verdict (needs Docker and the fake verifier image; see test/fixtures)');
});

describe('F-003-AC8', () => {
  it('the same locators reuse a stored pass without starting a run', async () => {
    const s = setup(pass);
    await s.service.submit(makeJob());
    await s.service.processQueue();
    const before = s.provider.created.length;
    const again = await s.service.submit(makeJob());
    expect(again).toMatchObject({ status: 'done', result: { verdict: 'passed' }, reusedFrom: 'sub-1' });
    expect(await s.service.processQueue()).toBe(0);
    expect(s.provider.created.length).toBe(before);
  });

  it('a stored rejection is reused too', async () => {
    const s = setup(reject);
    await s.service.submit(makeJob());
    await s.service.processQueue();
    expect(await s.service.submit(makeJob())).toMatchObject({ status: 'done', result: { verdict: 'rejected' } });
  });

  it('after couldnt_finish, the same locators start a new run', async () => {
    const s = setup((i) => (i === 0 ? { kind: 'timeout', step: 'check' } : reject()));
    await s.service.submit(makeJob());
    await s.service.processQueue();
    const again = await s.service.submit(makeJob());
    expect(again.status).toBe('queued');
    expect(await s.service.processQueue()).toBe(1);
  });
});

describe('F-003-AC9', () => {
  it.each(['challenge', 'submission', 'verifier'] as const)('a %s whose content no longer matches its hash is reported as tampered, and nothing runs', async (which) => {
    const job = makeJob();
    const s = setup(pass, { jobs: [job] });
    s.hasher.set(job[which].git, 'f'.repeat(64));
    const { id } = await s.service.submit(job);
    await s.service.processQueue();
    expect(await s.service.get(id)).toMatchObject({ status: 'tampered', tamperedLocator: which });
    expect(s.provider.created).toEqual([]);
  });
});

describe('F-003-AC10', () => {
  it('when the monthly budget is used up, runs wait in the queue and start once budget is available again', async () => {
    const oneRun = new FakeProvider(reject).maxCost(MACHINE.timeLimitMs);
    const s = setup(reject, { budgetCents: oneRun, jobs: [makeJob({ submissionModule: 'A' }), makeJob({ submissionModule: 'B' })] });
    const a = await s.service.submit(makeJob({ submissionModule: 'A' }));
    const b = await s.service.submit(makeJob({ submissionModule: 'B' }));
    // Use up almost the whole month, so not even one worst-case run fits.
    s.budget.tryReserve(oneRun - 1);
    expect(await s.service.processQueue()).toBe(0);
    expect(await s.service.get(a.id)).toMatchObject({ status: 'queued' });
    expect(await s.service.get(b.id)).toMatchObject({ status: 'queued' });
    s.clock.advance(31 * 24 * 3_600_000); // next month
    expect(await s.service.processQueue()).toBe(1);
    expect((await s.service.get(a.id))?.status).toBe('done');
  });

  it('spending in a month never exceeds the limit', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000 }), fc.array(fc.tuple(fc.integer({ min: 0, max: 5_000 }), fc.integer({ min: 0, max: 5_000 })), { maxLength: 50 }), (limit, runs) => {
        const budget = new MonthlyBudget(limit, () => 0);
        for (const [reserve, actual] of runs) {
          const r = budget.tryReserve(reserve);
          if (r) budget.settle(r, actual);
          expect(budget.usedThisMonth()).toBeLessThanOrEqual(limit);
        }
      }),
    );
  });
});

describe('F-003-AC11', () => {
  it('after runs, no machine is left', async () => {
    const s = setup((i) => [pass(), reject(), { kind: 'timeout' as const, step: 'check' as const }][i % 3]!);
    await s.service.submit(makeJob());
    await s.service.processQueue();
    expect(await s.provider.listMachines()).toEqual([]);
  });

  it('a machine whose destroy failed is alarmed and removed by the sweeper', async () => {
    const s = setup(reject, { provider: { failDestroy: new Set(['fake-0']) } });
    await s.service.submit(makeJob());
    await s.service.processQueue();
    expect(await s.provider.listMachines()).toEqual(['fake-0']);
    expect(await s.service.sweep()).toEqual(['fake-0']);
    expect(await s.provider.listMachines()).toEqual([]);
    expect(s.alarms.raised.filter((a) => a.kind === 'machine_left_over')).toHaveLength(2);
  });
});
