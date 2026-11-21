/**
 * The submission store on Postgres (PGlite: real Postgres compiled to
 * WebAssembly, so these tests need no server). The same behavior tests run
 * against the in-memory store, so both implementations stay interchangeable.
 */
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MIGRATIONS_FOLDER } from '../src/db/migrations.ts';
import type { RunResult } from '../src/runner-client.ts';
import { jobKey } from '../src/service.ts';
import { InMemorySubmissionStore, type SubmissionRecord, type SubmissionStore } from '../src/store.ts';
import { PostgresSubmissionStore } from '../src/store-postgres.ts';
import { drain, harness, runnerJob } from './f005-helpers.ts';

// Starting PGlite (Postgres in WebAssembly) can take several seconds while other test files run.
vi.setConfig({ testTimeout: 30_000 });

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
  verdict: 'passed',
  reason: 'ok',
  message: 'checks',
  hashes: { solution: '2'.repeat(64) },
  versions: { lean: 'v4.34.0' },
  logs: { 'check.log': 'ok' },
  machineId: 'm-1',
  durationMs: 1234,
  costCents: 3,
  rerun: 'docker run …',
};

let jobNumber = 0;
function record(id: string, overrides: Partial<SubmissionRecord> = {}): SubmissionRecord {
  const job = runnerJob(++jobNumber);
  return { id, job, key: jobKey(job), submittedAt: 1_000, status: 'queued', attempts: 0, infraFailures: 0, ...overrides };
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
    const r = record('a', {
      status: 'running',
      attempts: 2,
      infraFailures: 1,
      firstRun: RUN,
      currentRun: { attempt: 2, idempotencyKey: 'a:2', runId: 'run-7', reservation: { month: '2026-11', cents: 100 } },
    });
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

  it('clears optional fields that the update no longer has', async () => {
    const store = await makeStore();
    const r = record('a', { firstRun: RUN, currentRun: { attempt: 1, idempotencyKey: 'a:1', reservation: { month: '2026-11', cents: 1 } } });
    await store.add(r);
    await store.update({ ...record('a', done('passed')), job: r.job, key: r.key });
    const back = await store.get('a');
    expect(back?.firstRun).toBeUndefined();
    expect(back?.currentRun).toBeUndefined();
    expect(back?.result?.verdict).toBe('passed');
  });

  it('lists submissions by status, oldest first, ties by id', async () => {
    const store = await makeStore();
    await store.add(record('c', { submittedAt: 3 }));
    await store.add(record('b', { submittedAt: 1 }));
    await store.add(record('a', { submittedAt: 1 }));
    await store.add(record('d', { submittedAt: 0, status: 'running' }));
    expect((await store.listByStatus('queued')).map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect((await store.listByStatus('running')).map((r) => r.id)).toEqual(['d']);
  });

  it('F-005-AC2: finds only an original passed or rejected verdict for the same key', async () => {
    const store = await makeStore();
    const base = record('orig', done('rejected'));
    await store.add(base);
    await store.add({ ...record('copy', done('rejected')), key: base.key, reusedFrom: 'orig', submittedAt: 0 });
    await store.add({ ...record('cf', done('couldnt_finish')), key: base.key, submittedAt: 0 });
    expect((await store.findReusable(base.key))?.id).toBe('orig');
    expect(await store.findReusable('0'.repeat(64))).toBeUndefined();

    const onlyCouldntFinish = await makeStore();
    const cf = record('cf', done('couldnt_finish'));
    await onlyCouldntFinish.add(cf);
    expect(await onlyCouldntFinish.findReusable(cf.key)).toBeUndefined();
  });
});

describe('the service on the Postgres store', () => {
  it('F-005-AC5 and F-005-AC2: a pass needs two runs, and the same locators reuse it afterwards', async () => {
    const h = harness(() => ({ verdict: 'passed' }), { store: await postgresStore() });
    const first = await h.service.submit(runnerJob());
    await drain(h.service);
    expect((await h.service.get(first.id))?.result?.verdict).toBe('passed');
    expect(h.runner.created).toHaveLength(2);

    const again = await h.service.submit(runnerJob());
    expect(again).toMatchObject({ status: 'done', reusedFrom: first.id });
    await drain(h.service);
    expect(h.runner.created).toHaveLength(2);
  });
});
