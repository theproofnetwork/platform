import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { cloudSpend, jobs, outbox, type Job } from '@/db/verify-schema';
import type { Db, Executor, Tx } from '../ledger';
import { charge, priceOf, refund } from './wallet';

/**
 * The compute queue. A node leases a job and pays for it in short slices
 * instead of reserving it all: the lease is valid, and paid, until `paidUntil`,
 * and the node stops the job at that moment even when it can't reach us. There
 * is no time limit; a job runs until it ends or its account's wallet is empty.
 *
 * A finished run is final (run once). Only failures on our side are repeated.
 */

/** A lease is paid this far ahead. Nodes renew every minute, so one missed heartbeat is harmless. */
export const SLICE_MS = 120_000;
/** Failures on our side before a job stalls and operators are alarmed. */
export const MAX_RETRIES = 3;
/** The platform's cap on real cloud spending per month. */
export const PLATFORM_CAP_MICRO = 80_000_000n;

/** What an hour of the one machine class costs an account. */
export const PRICE_PER_HOUR_MICRO = 240_000n;

export interface QueueOptions {
  platformCapMicro?: bigint;
  now?: Date;
}

/** Queues a job, in the caller's transaction. The same subject again returns the job it has. */
export async function enqueue(
  tx: Executor,
  job: { accountId: string; subject: string; payload: unknown; pricePerHourMicro: bigint },
  now: Date = new Date(),
): Promise<Job> {
  await tx
    .insert(jobs)
    .values({ ...job, createdAt: now })
    .onConflictDoNothing({ target: jobs.subject });
  const [row] = await tx.select().from(jobs).where(eq(jobs.subject, job.subject));
  return row;
}

/**
 * Leases the oldest job to a node and charges its first slice. A job whose
 * account can't pay for one ends as out of quota. Null when nothing is queued
 * or the platform's monthly cap is reached.
 */
export async function lease(database: Db, nodeId: string, options: QueueOptions = {}): Promise<Job | null> {
  const now = options.now ?? new Date();
  const cap = options.platformCapMicro ?? PLATFORM_CAP_MICRO;
  for (;;) {
    const found = await database.transaction(async (tx) => {
      const [spend] = await tx
        .select()
        .from(cloudSpend)
        .where(eq(cloudSpend.month, monthOf(now)));
      if (spend && spend.spentMicro >= cap) return null;
      const [job] = await tx
        .select()
        .from(jobs)
        .where(eq(jobs.status, 'queued'))
        .orderBy(asc(jobs.seq))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!job) return null;
      const slice = await charge(tx, job.accountId, priceOf(SLICE_MS, job.pricePerHourMicro), job.id, now);
      if (!slice) {
        await end(tx, job, { outcome: 'quota_exhausted' }, now);
        return 'next' as const;
      }
      const [leased] = await tx
        .update(jobs)
        .set({
          status: 'leased',
          nodeId,
          startedAt: now,
          leaseNo: job.leaseNo + 1,
          paidUntil: new Date(now.getTime() + SLICE_MS),
          exhausted: false,
          chargedFreeMicro: slice.free,
          chargedPaidMicro: slice.paid,
        })
        .where(eq(jobs.id, job.id))
        .returning();
      return leased;
    });
    if (found !== 'next') return found;
  }
}

/**
 * Pays on until a slice from now. Returns until when the job may run: an
 * unchanged time means the wallet is empty and the job ends then. Null when
 * the lease is no longer this node's, so the node must stop at once.
 */
export async function heartbeat(
  database: Db,
  jobId: string,
  leaseNo: number,
  options: QueueOptions = {},
): Promise<Date | null> {
  const now = options.now ?? new Date();
  return database.transaction(async (tx) => {
    const job = await held(tx, jobId, leaseNo, now);
    if (!job) return null;
    const until = new Date(now.getTime() + SLICE_MS);
    const ms = until.getTime() - job.paidUntil.getTime();
    if (ms <= 0) return job.paidUntil;
    const slice = await charge(tx, job.accountId, priceOf(ms, job.pricePerHourMicro), job.id, now);
    if (!slice) {
      await tx.update(jobs).set({ exhausted: true }).where(eq(jobs.id, job.id));
      return job.paidUntil;
    }
    await tx
      .update(jobs)
      .set({
        paidUntil: until,
        exhausted: false,
        chargedFreeMicro: job.chargedFreeMicro + slice.free,
        chargedPaidMicro: job.chargedPaidMicro + slice.paid,
      })
      .where(eq(jobs.id, job.id));
    return until;
  });
}

/** The job ran to its end. Refunds the time it didn't use. False when the lease isn't this node's any more. */
export async function complete(
  database: Db,
  jobId: string,
  leaseNo: number,
  result: unknown,
  options: QueueOptions = {},
): Promise<boolean> {
  const now = options.now ?? new Date();
  return database.transaction(async (tx) => {
    const job = await held(tx, jobId, leaseNo, now);
    if (!job) return false;
    await giveBack(tx, job, unusedWorth(job, now), now);
    await end(tx, job, { outcome: 'ran', result }, now);
    return true;
  });
}

/** The node couldn't run the job: tried again, and free the first time. */
export async function failed(
  database: Db,
  jobId: string,
  leaseNo: number,
  options: QueueOptions = {},
): Promise<boolean> {
  const now = options.now ?? new Date();
  return database.transaction(async (tx) => {
    const job = await held(tx, jobId, leaseNo, now);
    if (!job) return false;
    // A submission can make its own sandbox fail, so only the first time is free.
    const all = job.chargedFreeMicro + job.chargedPaidMicro;
    await giveBack(tx, job, job.failures === 0 ? all : unusedWorth(job, now), now);
    await retry(tx, job, now);
    return true;
  });
}

/**
 * Ends leases that ran out. When the wallet was empty that is the job's end;
 * otherwise the node was lost, which is our failure. Returns how many.
 */
export async function expire(database: Db, options: QueueOptions = {}): Promise<number> {
  const now = options.now ?? new Date();
  const over = and(eq(jobs.status, 'leased'), lte(jobs.paidUntil, now));
  const due = await database.select({ id: jobs.id }).from(jobs).where(over).orderBy(asc(jobs.paidUntil));
  let count = 0;
  for (const { id } of due) {
    const done = await database.transaction(async (tx) => {
      const [job] = await tx
        .select()
        .from(jobs)
        .where(and(eq(jobs.id, id), over))
        .for('update', { skipLocked: true });
      if (!job) return false;
      if (job.exhausted) await end(tx, job, { outcome: 'quota_exhausted' }, now);
      else {
        await giveBack(tx, job, job.chargedFreeMicro + job.chargedPaidMicro, now);
        await retry(tx, job, now);
      }
      return true;
    });
    if (done) count++;
  }
  return count;
}

/** Adds to what the cloud really cost this month. */
export async function recordCloudSpend(tx: Executor, micro: bigint, now: Date = new Date()): Promise<void> {
  await tx
    .insert(cloudSpend)
    .values({ month: monthOf(now), spentMicro: micro })
    .onConflictDoUpdate({ target: cloudSpend.month, set: { spentMicro: sql`${cloudSpend.spentMicro} + ${micro}` } });
}

/** UTC, like the budget it caps. */
function monthOf(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/** The job, locked, if this lease still holds it. */
async function held(tx: Tx, jobId: string, leaseNo: number, now: Date): Promise<(Job & { paidUntil: Date }) | null> {
  const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for('update');
  if (!job || job.status !== 'leased' || job.leaseNo !== leaseNo) return null;
  if (!job.paidUntil || job.paidUntil <= now) return null;
  return { ...job, paidUntil: job.paidUntil };
}

/** What the paid time still ahead is worth. Rounded down: never more than it cost. */
function unusedWorth(job: { paidUntil: Date; pricePerHourMicro: bigint }, now: Date): bigint {
  return (BigInt(job.paidUntil.getTime() - now.getTime()) * job.pricePerHourMicro) / 3_600_000n;
}

async function giveBack(tx: Tx, job: Job, amount: bigint, now: Date): Promise<void> {
  const charged = { free: job.chargedFreeMicro, paid: job.chargedPaidMicro };
  const back = await refund(tx, job.accountId, amount, charged, job.id, now);
  await tx
    .update(jobs)
    .set({ chargedFreeMicro: charged.free - back.free, chargedPaidMicro: charged.paid - back.paid })
    .where(eq(jobs.id, job.id));
}

async function retry(tx: Tx, job: Job, now: Date): Promise<void> {
  const failures = job.failures + 1;
  const stalled = failures > MAX_RETRIES;
  await tx
    .update(jobs)
    .set({ status: stalled ? 'stalled' : 'queued', failures, nodeId: null, paidUntil: null, exhausted: false })
    .where(eq(jobs.id, job.id));
  if (stalled) await tx.insert(outbox).values({ kind: 'job.stalled', jobId: job.id, createdAt: now });
}

export type JobResult = { outcome: 'ran'; result: unknown } | { outcome: 'quota_exhausted' };

async function end(tx: Tx, job: Job, result: JobResult, now: Date): Promise<void> {
  await tx.update(jobs).set({ status: 'done', result, endedAt: now, paidUntil: null }).where(eq(jobs.id, job.id));
  await tx.insert(outbox).values({ kind: 'job.done', jobId: job.id, createdAt: now });
}
