import { and, asc, count, eq, gt, inArray, lte, ne, sql } from 'drizzle-orm';
import { accounts } from '@/db/schema';
import { fetches, fetchUsage, runFetches, runs, type FetchResult } from '@/db/verify-schema';
import type { FetchReport } from '@/lib/contract';
import type { GitRef } from '@/lib/locators';
import type { Db, Executor, Tx } from '../ledger';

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
/** After this long, a run's fetch is as urgent as others. */
const RUN_WAITS_MS = 5 * 60_000;
/** New repositories an account may ask for per day, and how long nodes may be busy with them. */
const PER_DAY = 100;
const MS_PER_DAY = 20 * 60_000;
/** The same of its runs, which are paid for. */
const PER_DAY_OF_RUNS = 500;
const MS_PER_DAY_OF_RUNS = 60 * 60_000;

export type Asked = { state: 'waiting' } | { state: 'ended'; result: FetchResult } | { state: 'too_many' };

/**
 * The platform account seeds thousands of markets, each from its own file of a repository, so it has no limits on
 * its fetches (#252), as it has none on open runs (#249).
 */
async function isPlatform(database: Executor, accountId: string): Promise<boolean> {
  const [row] = await database
    .select({ platform: accounts.isPlatform })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  return row?.platform === true;
}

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
    // A repository may have been made public, or a commit pushed, since. It stays as old as it is.
    await database
      .update(fetches)
      .set({ status: 'queued', result: null, failures: 0, retries: row.retries + 1 })
      .where(and(eq(fetches.id, row.id), eq(fetches.status, 'failed')));
  }
  if (row) return joinIn(database, row.id, accountId, forRun, now);
  if (accountId && !forRun && (await fetchLimitReached(database, accountId, now))) return { state: 'too_many' };
  await database
    .insert(fetches)
    .values({ accountId, forRun, repoUrl: ref.repoUrl, commit: ref.commit, keepFile, createdAt: now })
    .onConflictDoNothing();
  return { state: 'waiting' };
}

/**
 * Whether an account may ask for no new repository now (never the platform
 * account, #252). Submissions check it
 * also for a repository copied before, so that it doesn't tell whether one
 * was (issue #144).
 */
export async function fetchLimitReached(database: Executor, accountId: string, now: Date): Promise<boolean> {
  if (await isPlatform(database, accountId)) return false;
  const [open] = await database
    .select({ n: count() })
    .from(fetches)
    .where(
      and(eq(fetches.accountId, accountId), eq(fetches.forRun, false), inArray(fetches.status, ['queued', 'leased'])),
    );
  const [today] = await database
    .select({ n: count() })
    .from(fetches)
    .where(
      and(
        eq(fetches.accountId, accountId),
        eq(fetches.forRun, false),
        gt(fetches.createdAt, new Date(now.getTime() - 86_400_000)),
      ),
    );
  return open.n >= PER_ACCOUNT || today.n >= PER_DAY || (await usedUp(database, accountId, false, now));
}

/** Wants what is asked for already. Refused when it waits for an account whose day is used up, as this one's is. */
async function joinIn(database: Executor, id: string, accountId: string | null, forRun: boolean, now: Date) {
  if (accountId && !(await usedUp(database, accountId, forRun, now))) {
    await takeOver(database, id, accountId, forRun, now);
    if (!forRun)
      await database
        .update(fetches)
        .set({ wanted: true })
        .where(and(eq(fetches.id, id), eq(fetches.status, 'queued'), eq(fetches.wanted, false)));
  } else if (accountId && !forRun) {
    const [stuck] = await database
      .select({ id: fetches.id })
      .from(fetches)
      .where(and(eq(fetches.id, id), eq(fetches.status, 'queued'), sql`not (${leasable(now)})`));
    if (stuck) return { state: 'too_many' as const };
  }
  return { state: 'waiting' as const };
}

/**
 * A fetch that waits because its account's day is used up counts for another
 * one that wants it. Otherwise it stays whose it is: nobody can make it wait.
 * The caller has checked that the other's day isn't used up.
 */
export async function takeOver(database: Executor, id: string, accountId: string, forRun: boolean, now: Date) {
  await database
    .update(fetches)
    .set({ accountId, forRun })
    .where(and(eq(fetches.id, id), eq(fetches.status, 'queued'), sql`not (${leasable(now)})`));
}

/** Whether an account's runs have asked for too much today. */
export async function runsFetchTooMuch(tx: Executor, accountId: string, now: Date): Promise<boolean> {
  if (await isPlatform(tx, accountId)) return false;
  const [today] = await tx
    .select({ n: count() })
    .from(runFetches)
    .innerJoin(runs, eq(runs.id, runFetches.runId))
    .innerJoin(fetches, eq(fetches.id, runFetches.fetchId))
    .where(and(eq(runs.accountId, accountId), gt(fetches.createdAt, new Date(now.getTime() - 86_400_000))));
  return today.n >= PER_DAY_OF_RUNS || (await usedUp(tx, accountId, true, now));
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

/** How long nodes were busy today with what a fetch's account asked for. */
function busyToday(now: Date) {
  const since = new Date(now.getTime() - 86_400_000).toISOString();
  return sql<number>`(select coalesce(sum(u.ms), 0)::int from ${fetchUsage} u where u.account_id = ${fetches.accountId} and u.for_run = ${fetches.forRun} and u.at > ${since}::timestamptz)`;
}

/** Whether nodes have been busy for an account for too long today: for its runs, or for what it asked for. */
export async function usedUp(database: Executor, accountId: string, forRun: boolean, now: Date): Promise<boolean> {
  if (await isPlatform(database, accountId)) return false;
  const [today] = await database
    .select({ ms: sql<number>`coalesce(sum(${fetchUsage.ms}), 0)::int` })
    .from(fetchUsage)
    .where(
      and(
        eq(fetchUsage.accountId, accountId),
        eq(fetchUsage.forRun, forRun),
        gt(fetchUsage.at, new Date(now.getTime() - 86_400_000)),
      ),
    );
  return today.ms >= (forRun ? MS_PER_DAY_OF_RUNS : MS_PER_DAY);
}

/** The fetches nodes may do now. One whose account has used up its day waits (`takeOver`). */
export function leasable(now: Date) {
  const most = sql.raw(`case when verify.fetches.for_run then ${MS_PER_DAY_OF_RUNS} else ${MS_PER_DAY} end`);
  return and(
    eq(fetches.status, 'queued'),
    sql`(${busyToday(now)} < ${most} or exists (select 1 from public.accounts a where a.id = ${fetches.accountId} and a.is_platform))`,
  );
}

/**
 * The next waiting fetch, leased. What somebody waits for goes before what a
 * run needs, unless that has waited for a while; and whoever has kept nodes
 * busy the least today before others.
 */
export async function leaseFetch(database: Db, now: Date = new Date()) {
  return database.transaction(async (tx) => {
    const old = new Date(now.getTime() - RUN_WAITS_MS).toISOString();
    const [row] = await tx
      .select()
      .from(fetches)
      .where(leasable(now))
      .orderBy(
        sql`${fetches.forRun} and not ${fetches.wanted} and ${fetches.createdAt} > ${old}::timestamptz`,
        asc(busyToday(now)),
        asc(fetches.seq),
      )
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

/** The bundle of a repository at a commit that another fetch stored, which kept another file. */
export async function storedBundle(
  database: Executor,
  fetch: { id: string; repoUrl: string; commit: string },
): Promise<{ sha256: string; bytes: number } | null> {
  const rows = await database
    .select({ result: fetches.result })
    .from(fetches)
    .where(
      and(
        eq(fetches.repoUrl, fetch.repoUrl),
        eq(fetches.commit, fetch.commit),
        eq(fetches.status, 'done'),
        ne(fetches.id, fetch.id),
      ),
    )
    .limit(1);
  const result = rows[0]?.result;
  return result && 'bundleSha256' in result ? { sha256: result.bundleSha256, bytes: result.bytes } : null;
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
    await wasBusy(tx, row, Math.max(0, now.getTime() - leasedAt), now);
    if (report?.kind === 'fetched') {
      const { sha256, bundleSha256, bytes, keptFile, lineCount, sources, submodule } = report;
      // A node from before #78 sends no line count, and none is stored; from before #148, no browsable copy.
      const result = {
        sha256,
        bundleSha256,
        bytes,
        keptFile,
        ...(lineCount === undefined ? {} : { lineCount }),
        ...(sources === undefined ? {} : { sources }),
        ...(submodule === undefined ? {} : { submodule }),
      };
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

async function wasBusy(tx: Tx, row: { accountId: string | null; forRun: boolean }, ms: number, now: Date) {
  if (row.accountId) await tx.insert(fetchUsage).values({ accountId: row.accountId, forRun: row.forRun, ms, at: now });
}

/** Queues fetches again whose node was lost. Returns how many. */
export async function expireFetches(database: Db, now: Date = new Date()): Promise<number> {
  const over = and(eq(fetches.status, 'leased'), lte(fetches.leasedUntil, now));
  return database.transaction(async (tx) => {
    const lost = await tx.select().from(fetches).where(over).for('update', { skipLocked: true });
    for (const row of lost) {
      // The node was busy with it until it was lost, or still is.
      await wasBusy(tx, row, FETCH_LEASE_MS, now);
      await tx.update(fetches).set(again(row.failures, now)).where(eq(fetches.id, row.id));
    }
    return lost.length;
  });
}

function again(failures: number, now: Date) {
  return failures + 1 >= MAX_FAILURES
    ? { status: 'failed' as const, failures: failures + 1, result: { error: 'snapshot_failed' as const }, endedAt: now }
    : { status: 'queued' as const, failures: failures + 1 };
}
