import { and, asc, count, eq, gt, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { fetches, runFetches, runs, type FetchResult } from '@/db/verify-schema';
import type { FetchReport } from '@/lib/contract';
import type { GitRef } from '@/lib/locators';
import type { Db, Executor } from '../ledger';

/**
 * Copying repositories into the snapshot store, done by nodes that have a
 * network and run nothing else (`executor`, fetch mode). Fetching is free, so
 * it is bounded per account instead.
 */

/** Long enough for a fetch at its limits; a fetch is never renewed. */
export const FETCH_LEASE_MS = 300_000;
const MAX_FAILURES = 3;
/** Fetches an account may have waiting or running. */
const PER_ACCOUNT = 5;
/** A failure is final this long, and twice as long each time: after that, asking again tries again. */
const FAILED_FOR_MS = 60_000;
/** New repositories an account may ask for per day, and how long nodes may be busy with them. */
const PER_DAY = 100;
const MS_PER_DAY = 20 * 60_000;
/** The same of its runs, which are paid for. */
const PER_DAY_OF_RUNS = 500;
const MS_PER_DAY_OF_RUNS = 60 * 60_000;

export type Asked = { state: 'waiting' } | { state: 'ended'; result: FetchResult } | { state: 'too_many' };

/** Asks for a repository, or how it went. Safe to repeat. */
export async function askForFetch(
  database: Executor,
  ref: GitRef,
  keepFile: string,
  accountId: string | null,
  now: Date = new Date(),
  forRun = false,
): Promise<Asked> {
  const what = and(eq(fetches.repoUrl, ref.repoUrl), eq(fetches.commit, ref.commit), eq(fetches.keepFile, keepFile));
  const [row] = await database.select().from(fetches).where(what);
  if (row?.status === 'done' && row.result) return { state: 'ended', result: row.result };
  if (row?.status === 'failed' && row.result) {
    if (row.endedAt && now.getTime() - row.endedAt.getTime() < FAILED_FOR_MS * 2 ** Math.min(row.retries, 12))
      return { state: 'ended', result: row.result };
    // A repository may have been made public, or a commit pushed, since.
    await database
      .update(fetches)
      .set({ status: 'queued', result: null, failures: 0, retries: row.retries + 1, createdAt: now })
      .where(and(eq(fetches.id, row.id), eq(fetches.status, 'failed')));
    await takeOver(database, row.id, accountId, forRun, now);
    return { state: 'waiting' };
  }
  if (row) {
    await takeOver(database, row.id, accountId, forRun, now);
    return { state: 'waiting' };
  }
  if (accountId && !forRun) {
    const [open] = await database
      .select({ n: count() })
      .from(fetches)
      .where(
        and(eq(fetches.accountId, accountId), eq(fetches.forRun, false), inArray(fetches.status, ['queued', 'leased'])),
      );
    const [today] = await database
      .select({ n: count(), ms: sql<number>`coalesce(sum(${fetches.busyMs}), 0)::int` })
      .from(fetches)
      .where(
        and(
          eq(fetches.accountId, accountId),
          eq(fetches.forRun, false),
          gt(fetches.createdAt, new Date(now.getTime() - 86_400_000)),
        ),
      );
    if (open.n >= PER_ACCOUNT || today.n >= PER_DAY || today.ms >= MS_PER_DAY) return { state: 'too_many' };
  }
  await database
    .insert(fetches)
    .values({ accountId, forRun, repoUrl: ref.repoUrl, commit: ref.commit, keepFile, createdAt: now })
    .onConflictDoNothing();
  return { state: 'waiting' };
}

/** A waiting fetch that others want too counts for whoever it comes sooner for. */
async function takeOver(database: Executor, id: string, accountId: string | null, forRun: boolean, now: Date) {
  if (!accountId) return;
  const mine = busyToday(now, sql`${accountId}::uuid`, sql`${forRun}::boolean`);
  const sooner = forRun
    ? sql`${fetches.forRun} and ${mine} < ${busyToday(now)}`
    : sql`(${fetches.forRun} or ${mine} < ${busyToday(now)})`;
  await database
    .update(fetches)
    .set({ accountId, forRun })
    .where(and(eq(fetches.id, id), eq(fetches.status, 'queued'), sooner));
}

/** Whether an account's runs have asked for too much today. */
export async function runsFetchTooMuch(tx: Executor, accountId: string, now: Date): Promise<boolean> {
  const [today] = await tx
    .select({ n: count(), ms: sql<number>`coalesce(sum(${fetches.busyMs}), 0)::int` })
    .from(runFetches)
    .innerJoin(runs, eq(runs.id, runFetches.runId))
    .innerJoin(fetches, eq(fetches.id, runFetches.fetchId))
    .where(and(eq(runs.accountId, accountId), gt(fetches.createdAt, new Date(now.getTime() - 86_400_000))));
  return today.n >= PER_DAY_OF_RUNS || today.ms >= MS_PER_DAY_OF_RUNS;
}

/** Asks for a repository for a run. Its id, to look it up by. */
export async function wantFetch(tx: Executor, ref: GitRef, accountId: string, now: Date): Promise<string> {
  await askForFetch(tx, ref, '', accountId, now, true);
  const [row] = await tx
    .select({ id: fetches.id })
    .from(fetches)
    .where(and(eq(fetches.repoUrl, ref.repoUrl), eq(fetches.commit, ref.commit), eq(fetches.keepFile, '')));
  return row.id;
}

/** How long nodes were busy today with what an account asked for: the one of a fetch, or another. */
function busyToday(now: Date, account: SQL = sql`${fetches.accountId}`, forRun: SQL = sql`${fetches.forRun}`) {
  const since = new Date(now.getTime() - 86_400_000).toISOString();
  return sql<number>`(select coalesce(sum(f.busy_ms), 0)::int from ${fetches} f where f.account_id = ${account} and f.for_run = ${forRun} and f.created_at > ${since}::timestamptz)`;
}

/**
 * The fetches nodes may do now. One whose account has used up its day waits,
 * unless an account that hasn't asks for the same.
 */
export function leasable(now: Date) {
  const most = sql.raw(`case when verify.fetches.for_run then ${MS_PER_DAY_OF_RUNS} else ${MS_PER_DAY} end`);
  return and(eq(fetches.status, 'queued'), sql`${busyToday(now)} < ${most}`);
}

/** Whether nodes have been busy for an account's runs for too long today. */
export async function runsKeptBusy(tx: Executor, accountId: string, now: Date): Promise<boolean> {
  const [{ ms }] = (await tx.execute(sql`select ${busyToday(now, sql`${accountId}::uuid`, sql`true`)} as ms`)).rows as [
    { ms: number },
  ];
  return ms >= MS_PER_DAY_OF_RUNS;
}

/**
 * The next waiting fetch, leased. What somebody waits for goes before what a
 * run needs, and whoever has kept nodes busy the least today before others.
 */
export async function leaseFetch(database: Db, now: Date = new Date()) {
  return database.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(fetches)
      .where(leasable(now))
      .orderBy(asc(fetches.forRun), asc(busyToday(now)), asc(fetches.seq))
      .limit(1)
      .for('update', { skipLocked: true });
    if (!row) return null;
    const [leased] = await tx
      .update(fetches)
      .set({ status: 'leased', leaseNo: row.leaseNo + 1, leasedUntil: new Date(now.getTime() + FETCH_LEASE_MS) })
      .where(eq(fetches.id, row.id))
      .returning();
    return leased;
  });
}

const heldBy = (id: string, leaseNo: number, now: Date) =>
  and(eq(fetches.id, id), eq(fetches.status, 'leased'), eq(fetches.leaseNo, leaseNo), gt(fetches.leasedUntil, now));

export async function holdsFetch(database: Db, id: string, leaseNo: number, now: Date): Promise<boolean> {
  return (
    (
      await database
        .select({ id: fetches.id })
        .from(fetches)
        .where(heldBy(id, leaseNo, now))
    ).length > 0
  );
}

/** Ends a lease with what came of it; null: the node couldn't do it. False when the lease is over. */
export async function endFetch(
  database: Db,
  id: string,
  leaseNo: number,
  report: FetchReport | null,
  now: Date = new Date(),
): Promise<boolean> {
  return database.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(fetches)
      .where(heldBy(id, leaseNo, now))
      .for('update');
    if (!row) return false;
    const leasedAt = (row.leasedUntil?.getTime() ?? now.getTime()) - FETCH_LEASE_MS;
    const busyMs = row.busyMs + Math.max(0, now.getTime() - leasedAt);
    await tx.update(fetches).set({ busyMs }).where(eq(fetches.id, id));
    if (report?.kind === 'fetched') {
      const { sha256, bundleSha256, bytes, keptFile } = report;
      const result = { sha256, bundleSha256, bytes, keptFile };
      await tx.update(fetches).set({ status: 'done', result, endedAt: now }).where(eq(fetches.id, id));
    } else if (report) {
      await tx
        .update(fetches)
        .set({ status: 'failed', result: { error: report.error }, endedAt: now })
        .where(eq(fetches.id, id));
    } else {
      await tx.update(fetches).set(again(row.failures, now)).where(eq(fetches.id, id));
    }
    return true;
  });
}

/** Queues fetches again whose node was lost. Returns how many. */
export async function expireFetches(database: Db, now: Date = new Date()): Promise<number> {
  const over = and(eq(fetches.status, 'leased'), lte(fetches.leasedUntil, now));
  return database.transaction(async (tx) => {
    const lost = await tx.select().from(fetches).where(over).for('update', { skipLocked: true });
    for (const row of lost) {
      // The node was busy with it until it was lost, or still is.
      const busyMs = row.busyMs + FETCH_LEASE_MS;
      await tx
        .update(fetches)
        .set({ ...again(row.failures, now), busyMs })
        .where(eq(fetches.id, row.id));
    }
    return lost.length;
  });
}

function again(failures: number, now: Date) {
  return failures + 1 >= MAX_FAILURES
    ? { status: 'failed' as const, failures: failures + 1, result: { error: 'snapshot_failed' as const }, endedAt: now }
    : { status: 'queued' as const, failures: failures + 1 };
}
