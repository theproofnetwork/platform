/** The monthly budget in Postgres (PGlite), so a restart keeps the month's spending. */
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostgresBudget } from '../src/budget-postgres.ts';
import { MIGRATIONS_FOLDER } from '../src/db/migrations.ts';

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

describe('F-003-AC10: the monthly budget in Postgres', () => {
  it('reserves up to the limit, refuses beyond it, and settles at the real cost', async () => {
    const budget = new PostgresBudget(await database(), 100, () => Date.UTC(2026, 10, 21));
    const a = await budget.tryReserve(60);
    expect(a).toEqual({ month: '2026-11', cents: 60 });
    expect(await budget.tryReserve(50)).toBeNull();
    await budget.settle(a!, 20);
    expect(await budget.usedThisMonth()).toBe(20);
    expect(await budget.tryReserve(80)).not.toBeNull();
    expect(await budget.tryReserve(1)).toBeNull();
  });

  it('never charges more than was reserved', async () => {
    const budget = new PostgresBudget(await database(), 100, () => Date.UTC(2026, 10, 21));
    await budget.settle((await budget.tryReserve(30))!, 500);
    expect(await budget.usedThisMonth()).toBe(30);
  });

  it('keeps the spending across a restart', async () => {
    const db = await database();
    const now = () => Date.UTC(2026, 10, 21);
    await new PostgresBudget(db, 100, now).tryReserve(90);
    const afterRestart = new PostgresBudget(db, 100, now);
    expect(await afterRestart.usedThisMonth()).toBe(90);
    expect(await afterRestart.tryReserve(20)).toBeNull();
  });

  it('starts every month at zero', async () => {
    let now = Date.UTC(2026, 10, 30, 23, 0);
    const budget = new PostgresBudget(await database(), 100, () => now);
    expect(await budget.tryReserve(100)).not.toBeNull();
    expect(await budget.tryReserve(1)).toBeNull();
    now = Date.UTC(2026, 11, 1, 0, 0);
    expect(await budget.tryReserve(100)).toEqual({ month: '2026-12', cents: 100 });
  });

  it('never reserves past the limit, even for requests at the same time', async () => {
    const budget = new PostgresBudget(await database(), 100, () => Date.UTC(2026, 10, 21));
    const results = await Promise.all(Array.from({ length: 10 }, () => budget.tryReserve(30)));
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await budget.usedThisMonth()).toBe(90);
  });
});
