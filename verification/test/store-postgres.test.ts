/**
 * The submission store on Postgres (PGlite: real Postgres compiled to
 * WebAssembly, so these tests need no server). The same behavior tests run
 * against the in-memory store, so both implementations stay interchangeable.
 */
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeClock, FakeProvider } from '../src/adapters/fake.ts';
import { MemoryAlarms } from '../src/alarms.ts';
import { MonthlyBudget } from '../src/budget.ts';
import { InMemoryEvidenceStore } from '../src/evidence.ts';
import { MIGRATIONS_FOLDER } from '../src/db/migrations.ts';
import type { RunResult } from '../src/run-once.ts';
import { jobKey, VerificationService } from '../src/service.ts';
import { InMemorySubmissionStore, type SubmissionRecord, type SubmissionStore } from '../src/store.ts';
import { PostgresSubmissionStore } from '../src/store-postgres.ts';
import { honestHasher, makeJob, pass } from './helpers.ts';

const clients: PGlite[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

async function postgresStore(): Promise<PostgresSubmissionStore> {
  const client = new PGlite();
  clients.push(client);
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return new PostgresSubmissionStore(db);
}

const RUN: RunResult = {
  machineId: 'm-1',
  verdict: 'passed',
  reason: 'ok',
  message: 'checks',
  hashes: { solution: '2'.repeat(64) },
  versions: { lean: 'v4.34.0' },
  logs: { 'check.log': 'ok' },
  durationMs: 1234,
};

function record(id: string, overrides: Partial<SubmissionRecord> = {}): SubmissionRecord {
  const job = makeJob({ submissionCommit: id.padEnd(40, '0').replace(/[^0-9a-f]/g, 'e').slice(0, 40) });
  return { id, job, key: jobKey(job), submittedAt: 1_000, status: 'queued', infraFailures: 0, ...overrides };
}

const done = (verdict: 'passed' | 'rejected' | 'couldnt_finish') => ({
  status: 'done' as const,
  result: { verdict, reason: 'r', message: 'm', evidenceUrl: 'memory://evidence/x', decidedAt: '2026-11-21T00:00:00.000Z' },
});

describe.each([
  ['in memory', async (): Promise<SubmissionStore> => new InMemorySubmissionStore()],
  ['Postgres (PGlite)', postgresStore],
])('submission store: %s', (_name, makeStore) => {
  it('returns what was added, including nested and optional fields', async () => {
    const store = await makeStore();
    const r = record('a', { firstRun: RUN, infraFailures: 2, tamperedLocator: 'verifier' });
    await store.add(r);
    expect(await store.get('a')).toEqual(r);
    expect(await store.get('missing')).toBeUndefined();
  });

  it('refuses a duplicate id and an update of an unknown id', async () => {
    const store = await makeStore();
    await store.add(record('a'));
    await expect(store.add(record('a'))).rejects.toThrow();
    await expect(store.update(record('b'))).rejects.toThrow(/unknown submission/);
  });

  it('clears an optional field that the update no longer has', async () => {
    const store = await makeStore();
    await store.add(record('a', { firstRun: RUN }));
    const updated = record('a', done('passed'));
    await store.update(updated);
    const back = await store.get('a');
    expect(back?.firstRun).toBeUndefined();
    expect(back?.result?.verdict).toBe('passed');
  });

  it('lists only queued submissions, oldest first, ties by id', async () => {
    const store = await makeStore();
    await store.add(record('c', { submittedAt: 3 }));
    await store.add(record('b', { submittedAt: 1 }));
    await store.add(record('a', { submittedAt: 1 }));
    await store.add(record('d', { submittedAt: 0, status: 'running' }));
    expect((await store.queued()).map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('F-003-AC8: finds only an original passed or rejected verdict for the same key', async () => {
    const store = await makeStore();
    const base = record('orig', done('rejected'));
    await store.add(base);
    await store.add({ ...record('copy', done('rejected')), key: base.key, reusedFrom: 'orig', submittedAt: 0 });
    await store.add({ ...record('cf', done('couldnt_finish')), key: base.key, submittedAt: 0 });
    expect((await store.findReusable(base.key))?.id).toBe('orig');
    expect(await store.findReusable('0'.repeat(64))).toBeUndefined();

    const onlyCouldntFinish = await makeStore();
    await onlyCouldntFinish.add(record('cf', done('couldnt_finish')));
    expect(await onlyCouldntFinish.findReusable(record('cf').key)).toBeUndefined();
  });
});

describe('the service on the Postgres store', () => {
  it('F-003-AC6 and F-003-AC8: a pass needs two runs, and the same locators reuse it afterwards', async () => {
    const clock = new FakeClock();
    const provider = new FakeProvider(pass, { clock });
    const store = await postgresStore();
    const job = makeJob();
    let n = 0;
    const service = new VerificationService({
      provider,
      hasher: honestHasher(job),
      store,
      budget: new MonthlyBudget(1_000_000, clock.now),
      evidence: new InMemoryEvidenceStore(),
      alarms: new MemoryAlarms(),
      now: clock.now,
      newId: () => `sub-${++n}`,
    });

    const first = await service.submit(job);
    expect(await service.processQueue()).toBe(2);
    expect((await service.get(first.id))?.result?.verdict).toBe('passed');
    expect(provider.created).toHaveLength(2);

    const again = await service.submit(job);
    expect(again.status).toBe('done');
    expect(again.reusedFrom).toBe(first.id);
    expect(await service.processQueue()).toBe(0);
    expect(provider.created).toHaveLength(2);
  });
});
