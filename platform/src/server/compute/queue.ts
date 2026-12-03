import { and, asc, count, eq, gt, gte, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import {
  archives,
  cloudSpend,
  jobs,
  nodes,
  outbox,
  results,
  runs,
  steps,
  wallets,
  type Job,
  type Run,
  type RunPayload,
  type RunResultRow,
  type StoredReport,
} from '@/db/verify-schema';
import { AGAIN, atLeast, fetchGroup, heldOf, type Resources, type StepReport } from '@/lib/contract';
import { baseGroup, plan, type Plan, type PlannedStep } from '@/lib/contract/expand';
import { decide, nextGroups, problem, rejection } from '@/lib/contract/verdict';
import type { Db, Executor, Tx } from '../ledger';
import {
  archiveKey,
  archiveOf,
  groupKey,
  growArchive,
  homeOf,
  isShared,
  keepResults,
  resultsOf,
  reusedKey,
  startOf,
  type Archive,
  type Reused,
} from './archive';
import { copyAgain, digestOf } from './images';
import { isolated } from './isolated';
import { askAll, settled } from './sources';
import { charge, lockWallet, priceOf, refilled, refund } from './wallet';

/**
 * The compute queue. A run is one use of a verifier's entry point. Its steps
 * are rows; a job is the set of steps that is leased together, today those of
 * one group. A job is queued once the groups it reads from are finished.
 *
 * A node pays for a job in short slices instead of reserving it all: the lease
 * is valid, and paid, until `paidUntil`, and the node stops the job at that
 * moment even when it can't reach us. There is no time limit; a run goes on
 * until it ends or its account's wallet is empty.
 *
 * What ran is final (run once). Only failures on our side are repeated, and
 * only the job they happened in.
 *
 * Locks are taken in one order, so nothing deadlocks: run, its open jobs, wallet, results and archives;
 * nodes after the wallet, and several of them sorted by id (`countFailures`).
 */

/** A lease is paid this far ahead. Nodes renew every minute, so one missed heartbeat is harmless. */
export const SLICE_MS = 120_000;
/** Failures on our side before a run stalls and operators are alarmed. */
export const MAX_RETRIES = 3;
/** Before a job is tried again: this, then twice and four times as long. */
export const RETRY_MS = 30_000;
/** And for this long, not on the node that failed it. */
export const OTHER_NODE_MS = 10 * 60_000;
/** A node that failed this many jobs that ended well on others gets none for a while. */
export const SICK_FAILURES = 3;
export const SICK_MS = 30 * 60_000;
/** Jobs of an account per day whose first failure is refunded in full. */
export const FREE_FAILURES_PER_DAY = 5;
/** And how much of it. A build that saves its progress loses no more. */
export const FREE_FAILURE_MS = 20 * 60_000;
/** A run costs at least this long: a machine waits for the next one, so runs of seconds mustn't keep one up for little. */
export const MIN_PAID_MS = 60_000;
/** More than any honest run stores in archives, even with all of Mathlib. */
export const MAX_RUN_ARCHIVE_BYTES = 60_000_000_000;
/** How often a job may stop half way and go on. */
const MAX_HALVES = 40;
/** The platform's cap on real cloud spending per month. */
export const PLATFORM_CAP_MICRO = 80_000_000n;
/** Fetching is free, so it has its own part of it. */
export const FETCH_CAP_MICRO = 15_000_000n;

/** Beyond this part of the cap nothing new of the free quota is accepted, so that paid work goes on. What was accepted runs. */
export function reserveOf(cap: bigint): bigint {
  return (cap * 4n) / 5n;
}

/** Whether the platform's budget accepts nothing more of an account this month. */
export async function budgetEnds(tx: Executor, accountId: string, now: Date): Promise<boolean> {
  const [spend] = await tx
    .select()
    .from(cloudSpend)
    .where(eq(cloudSpend.month, monthOf(now)));
  if (!spend || spend.spentMicro < reserveOf(PLATFORM_CAP_MICRO)) return false;
  if (spend.spentMicro >= PLATFORM_CAP_MICRO) return true;
  const [wallet] = await tx.select().from(wallets).where(eq(wallets.accountId, accountId));
  return !wallet || wallet.paidMicro + wallet.creditLimitMicro <= 0n;
}

/** A node that failed job after job: gets none now, and doesn't count as one. */
export function sick(now: Date) {
  return and(gte(nodes.failures, SICK_FAILURES), gt(nodes.failedAt, new Date(now.getTime() - SICK_MS)));
}

/**
 * How long one lease request goes on ending jobs that earlier runs made, or that their runs no longer
 * need, before it answers that there is nothing. A node gives up on a request after 30 s, and a job
 * leased after that would wait for its lease to run out (#274).
 */
export const LEASE_BUDGET_MS = 15_000;

/** How many waiting jobs a node looks at in one go. */
const CANDIDATES = 50;

/**
 * For this long after it is due, a job waits for an idle node that has more of what it needs
 * unpacked, rather than go to one that has to fetch it: that takes minutes for a large image or
 * archive (#23). Then any node takes it.
 */
export const WARM_WAIT_MS = 15_000;
/** What a node said it has counts for this long. An idle one asks every few seconds. */
export const HELD_FRESH_MS = 10_000;
/**
 * Only so many of the first jobs in line (in the order without what nodes have) are looked at for
 * what a node has, so that a long queue costs each lease little.
 */
export const WARM_CANDIDATES = 100;
/** How many of its last leases count for whether a node is trusted with what it says it has. */
export const ENDS_KEPT = 10;
/**
 * What a node has counts only while at least this share (in percent) of its last leases ended well,
 * and at least one did. So a node that says it has everything and then stalls never gets first pick.
 */
export const WELL_PERCENT = 90;
/** And only while it holds fewer than this many jobs that need what it says it has. */
export const MAX_WARM_LEASED = 2;

/** A unit is one CPU with 4 GB. The dearer of the two counts. */
const UNIT_PER_HOUR_MICRO = 60_000n;
const UNIT_MEMORY_MB = 4096;

export function pricePerHour(r: Resources): bigint {
  return BigInt(Math.max(r.cpus, Math.ceil(r.memoryMb / UNIT_MEMORY_MB))) * UNIT_PER_HOUR_MICRO;
}

export interface QueueOptions {
  platformCapMicro?: bigint;
  now?: Date;
}

/** What a node has unpacked: images by digest, and directories that steps read by their hash. */
export interface Held {
  images?: string[];
  trees?: string[];
}

export interface NewRun {
  accountId: string;
  subject: string;
  entrypoint: string;
  payload: RunPayload;
  /** More than a group's default, if the account chose so. Never below its minimum. */
  resources?: Record<string, Resources>;
}

/** What a group runs on. */
function resourcesOf(run: NewRun, group: string): Resources {
  const { min, default: standard } = run.payload.manifest.groups[group];
  const chosen = run.resources?.[group] ?? standard;
  if (!atLeast(chosen, min)) throw new Error(`group "${group}" needs more than that`);
  return chosen;
}

/** What the first slice of a run costs: what an account needs to start it. */
export function firstSlice(run: Pick<NewRun, 'entrypoint' | 'payload' | 'resources'>): bigint {
  const entry = plan(run.payload.manifest.entrypoints[run.entrypoint], []);
  const first = nextGroups(entry, [], [], []);
  const prices = first.map((g) => priceOf(SLICE_MS, pricePerHour(resourcesOf(run as NewRun, g))));
  return prices.reduce((a, b) => (a < b ? b : a), 0n);
}

/** Starts a run, in the caller's transaction. The same subject again returns the run it has. */
export async function startRun(tx: Executor, run: NewRun, now: Date = new Date()): Promise<Run> {
  const { accountId, subject, entrypoint, payload } = run;
  const entry = payload.manifest.entrypoints[entrypoint];
  if (!entry) throw new Error(`no entry point "${entrypoint}"`);
  // Every group is checked now, so a run never fails on it half way.
  const chosen = Object.fromEntries([...new Set(entry.steps.map((s) => s.group))].map((g) => [g, resourcesOf(run, g)]));
  const [made] = await tx
    .insert(runs)
    .values({ accountId, subject, entrypoint, payload: { ...payload, resources: chosen }, createdAt: now })
    .onConflictDoNothing({ target: runs.subject })
    .returning();
  if (!made) return (await tx.select().from(runs).where(eq(runs.subject, subject)))[0];
  const first = plan(entry, []);
  await queueGroups(tx, made, first, [], nextGroups(first, [], [], []), now);
  return made;
}

async function queueGroups(
  tx: Executor,
  run: Run,
  entry: Plan,
  reports: StepReport[],
  groups: string[],
  now: Date,
): Promise<Job[]> {
  const queued: Job[] = [];
  for (const group of groups) {
    const own = entry.steps.filter((s) => s.group === group);
    if (own[0].fetch) {
      await askAll(tx, run, own[0].fetch, reports, now);
      await tx.insert(steps).values({ runId: run.id, name: own[0].name });
      continue;
    }
    const growing = own.find((s) => s.outputs.some((o) => o.grows));
    const resources = run.payload.resources[baseGroup(group)];
    const names = new Set(own.map((s) => s.name));
    const reads = own.flatMap((s) => s.inputs).flatMap((ref) => treeOf(ref, names, entry, reports) ?? []);
    const [job] = await tx
      .insert(jobs)
      .values({
        runId: run.id,
        group,
        accountId: run.accountId,
        resources,
        pricePerHourMicro: pricePerHour(resources),
        archiveKey: growing ? archiveKey(run, entry, growing, reports) : null,
        images: [...new Set(own.map((s) => digestOf(s.image)))],
        reads: [...new Set(reads)],
        createdAt: now,
      })
      .returning();
    await tx.insert(steps).values(own.map((s) => ({ runId: run.id, name: s.name, jobId: job.id })));
    queued.push(job);
  }
  return queued;
}

/** The hash of a directory from an earlier group that a step reads, as the node gets it: what it keeps unpacked. */
function treeOf(ref: string, own: Set<string>, entry: Plan, reports: StepReport[]): string | null {
  const [from, name] = ref.split('.');
  if (from === 'job' || own.has(from)) return null;
  const step: PlannedStep | undefined = entry.steps.find((s) => s.name === from);
  const output = step?.outputs.find((o) => o.name === name);
  const made = reports.find((r) => r.step === from)?.outputs.find((o) => o.name === name);
  if (!step || !output || !made || (step.fetch && name === 'lock')) return null;
  return output.tree || output.grows ? made.sha256 : null;
}

/** How many of a job's images and the directories it reads a node has, by what it said. */
function warmth(images: SQL, trees: SQL, job = { images: sql`${jobs.images}`, reads: sql`${jobs.reads}` }): SQL {
  return sql`((select count(*) from unnest(${job.images}) i where i = any(${images})) + (select count(*) from unnest(${job.reads}) r where r = any(${trees})))`;
}

/** Whether enough of a node's last leases ended well (`WELL_PERCENT`) for what it says it has to count. */
function endsWell(endedWell: SQL): SQL {
  return sql`(cardinality(${endedWell}) > 0 and (select count(*) from unnest(${endedWell}) e where e) * 100 >= cardinality(${endedWell}) * ${WELL_PERCENT})`;
}

/** A node's `endedWell` with how one more lease ended, and at most `ENDS_KEPT` before it. Written in `countFailures`. */
function withEnd(well: boolean): SQL {
  return sql`(array_append(${nodes.endedWell}, ${well}))[greatest(1, cardinality(${nodes.endedWell}) + 2 - ${ENDS_KEPT}::int):]`;
}

/**
 * Keeps what a node says it has, writing the lists only when they changed, as an idle node asks every
 * few seconds. Returns whether it counts: only while its leases end well and it holds fewer than
 * `MAX_WARM_LEASED` jobs that need what it has.
 */
async function sayHeld(database: Db, nodeId: string, held: Held, now: Date): Promise<boolean> {
  const counts = {
    counts: sql<boolean>`${endsWell(sql`${nodes.endedWell}`)} and (select count(*) from ${jobs} busy
      where busy.node_id = ${nodeId} and busy.status = 'leased'
        and ${warmth(sql`${nodes.heldImages}`, sql`${nodes.heldTrees}`, { images: sql`busy.images`, reads: sql`busy.reads` })} > 0) < ${MAX_WARM_LEASED}`,
  };
  const images = held.images ?? [];
  const trees = held.trees ?? [];
  const [changed] = await database
    .update(nodes)
    .set({ heldImages: images, heldTrees: trees, heldAt: now })
    .where(and(eq(nodes.id, nodeId), or(ne(nodes.heldImages, images), ne(nodes.heldTrees, trees))))
    .returning(counts);
  const [same] = changed
    ? [changed]
    : await database.update(nodes).set({ heldAt: now }).where(eq(nodes.id, nodeId)).returning(counts);
  return !!same?.counts;
}

/** A leased job with what its node needs to know. */
export interface Leased {
  job: Job & { paidUntil: Date };
  run: Run;
  reports: StepReport[];
  /** What its archive starts from: its own key's, or an earlier verifier's (issue #41, `archive_base`). */
  archive?: Archive;
}

/**
 * Leases the oldest job that fits a node and charges its first slice. A run
 * whose account can't pay for one ends as out of quota. Null when nothing fits
 * or the platform's monthly cap is reached.
 *
 * What the node has unpacked (`held`) counts only among the accounts with the
 * fewest jobs running: of their jobs, the one it has most of goes first. And a
 * job waits up to `WARM_WAIT_MS` for an idle node that has more of it. Both
 * look only at the first `WARM_CANDIDATES` in line, and count what a node has
 * only while its leases end well (`WELL_PERCENT`) and it holds fewer than
 * `MAX_WARM_LEASED` jobs that need it. A node that says nothing, or doesn't
 * count, has nothing, which is the order without either.
 */
export async function lease(
  database: Db,
  nodeId: string,
  options: QueueOptions & { held?: Held; budgetMs?: number } = {},
): Promise<Leased | null> {
  const now = options.now ?? new Date();
  const until = Date.now() + (options.budgetMs ?? LEASE_BUDGET_MS);
  const cap = options.platformCapMicro ?? PLATFORM_CAP_MICRO;
  // Capped again: whatever it says, it costs the queue little.
  const counts = await sayHeld(database, nodeId, heldOf(options.held), now);
  // What a node that doesn't count has, is as nothing.
  const mine = counts ? warmth(sql`${nodes.heldImages}`, sql`${nodes.heldTrees}`) : sql`0`;
  const theirs = warmth(sql.raw('other.held_images'), sql.raw('other.held_trees'));
  const waitsSince = new Date(now.getTime() - WARM_WAIT_MS);
  const freshSince = new Date(now.getTime() - HELD_FRESH_MS);
  const sickSince = new Date(now.getTime() - SICK_MS);
  const fewestRunning = sql`(select count(*) from ${jobs} busy where busy.account_id = ${jobs.accountId} and busy.status = 'leased')`;
  for (;;) {
    const found = await database.transaction(async (tx) => {
      const [spend] = await tx
        .select()
        .from(cloudSpend)
        .where(eq(cloudSpend.month, monthOf(now)));
      if (spend && spend.spentMicro >= cap) return null;
      // The first in line it could take, in the order without what nodes have.
      const first = tx
        .select({ id: jobs.id })
        .from(jobs)
        .innerJoin(nodes, eq(nodes.id, nodeId))
        .where(
          and(
            eq(jobs.status, 'queued'),
            sql`not coalesce(${sick(now)}, false)`,
            or(isNull(jobs.retryAt), lte(jobs.retryAt, now)),
            // Another node first, if one failed it.
            sql`(${jobs.retryAt} is null or ${jobs.nodeId} <> ${nodeId} or ${jobs.retryAt} <= ${new Date(now.getTime() - OTHER_NODE_MS)})`,
            sql`(${jobs.resources}->>'cpus')::int <= ${nodes.cpus}`,
            sql`(${jobs.resources}->>'memoryMb')::int <= ${nodes.memoryMb}`,
            sql`(${jobs.resources}->>'diskMb')::int <= ${nodes.diskMb}`,
            // One job at a time adds to an archive; the next one then has less to do.
            sql`not exists (select 1 from ${jobs} other where other.archive_key = ${jobs.archiveKey} and other.status = 'leased')`,
          ),
        )
        .orderBy(fewestRunning, asc(jobs.seq))
        .limit(WARM_CANDIDATES);
      const waiting = await tx
        .select({ id: jobs.id, runId: jobs.runId })
        .from(jobs)
        .innerJoin(nodes, eq(nodes.id, nodeId))
        .where(
          and(
            inArray(jobs.id, first),
            // Not yet, if an idle node that could take it has more of it, and counts.
            sql`not (coalesce(${jobs.retryAt}, ${jobs.createdAt}) > ${waitsSince} and exists (
              select 1 from ${nodes} other
              where other.id <> ${nodeId} and other.pool = 'compute' and other.revoked_at is null
                and other.expires_at > ${now} and other.held_at > ${freshSince}
                and not (other.failures >= ${SICK_FAILURES} and other.failed_at > ${sickSince})
                and ${endsWell(sql.raw('other.ended_well'))}
                and (${jobs.resources}->>'cpus')::int <= other.cpus
                and (${jobs.resources}->>'memoryMb')::int <= other.memory_mb
                and (${jobs.resources}->>'diskMb')::int <= other.disk_mb
                and (${jobs.retryAt} is null or other.id is distinct from ${jobs.nodeId})
                and not exists (select 1 from ${jobs} busy where busy.node_id = other.id and busy.status = 'leased')
                and ${theirs} > ${mine}))`,
          ),
        )
        // Whoever has the least running goes first; of those, what this node has most of; the oldest of those.
        .orderBy(...(counts ? [fewestRunning, sql`${mine} desc`] : [fewestRunning]), asc(jobs.seq))
        .limit(CANDIDATES);
      for (const { id, runId } of waiting) {
        // Skips runs another node is leasing from right now.
        const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update', { skipLocked: true });
        // A run that ended without them (#127): nothing is left to do, and nothing was paid for a queued job.
        // Cancelled, not only passed over, or machines would be started for them.
        if (run && run.status !== 'running' && (await tryLockOpenJobs(tx, run.id))) {
          await tx
            .update(jobs)
            .set({ status: 'cancelled', endedAt: now })
            .where(and(eq(jobs.runId, run.id), eq(jobs.status, 'queued')));
          return 'next' as const;
        }
        // A node that is busy with one of them mustn't make this one wait.
        const [job] =
          run && (await tryLockOpenJobs(tx, run.id))
            ? await tx
                .select()
                .from(jobs)
                .where(and(eq(jobs.id, id), eq(jobs.status, 'queued')))
                .for('update')
            : [];
        if (run && job && (await archiveFree(tx, job))) return take(tx, run, job, nodeId, now);
      }
      return null;
    });
    if (found !== 'next') return found;
    // What was done is kept; the node asks again in a moment, before it gives up on this request.
    if (Date.now() > until) return null;
  }
}

/** Asked again under a lock, as two nodes may look at once. */
async function archiveFree(tx: Tx, job: Job): Promise<boolean> {
  if (!job.archiveKey) return true;
  const { rows } = await tx.execute(
    sql`select pg_try_advisory_xact_lock(hashtextextended(${job.archiveKey}, 0)) as ok`,
  );
  if (!rows[0]?.ok) return false;
  const held = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.archiveKey, job.archiveKey), eq(jobs.status, 'leased')));
  return held.length === 0;
}

/**
 * Charges the first slice and leases the job, or ends its run when the wallet
 * is empty. What an earlier run made of the same is taken from there instead,
 * for free: whoever was first paid for it.
 */
async function take(tx: Tx, run: Run, job: Job, nodeId: string, now: Date): Promise<Leased | 'next'> {
  const earlier = await reportsOf(tx, run.id);
  // Also when nothing is charged: ending the run may give something back.
  await lockWallet(tx, job.accountId, now);
  // Usually done when it was queued (`advance`) or a minute later (`settleHits`); this is what is left.
  const made = await fromEarlier(tx, run, job, earlier, now);
  if (made) {
    await advance(tx, run, [...earlier, ...made], now);
    return 'next' as const;
  }
  const slice = await charge(tx, job.accountId, priceOf(SLICE_MS, job.pricePerHourMicro), job.id, now);
  if (!slice) {
    await finish(tx, run, { outcome: 'quota_exhausted' }, now);
    return 'next' as const;
  }
  const paidUntil = new Date(now.getTime() + SLICE_MS);
  const archive = job.archiveKey ? await startOf(tx, job.archiveKey, reusedKeyOf(run, job, earlier)) : undefined;
  // An earlier verifier's is only read (issue #41).
  if (archive?.key === job.archiveKey)
    await tx.update(archives).set({ usedAt: now }).where(eq(archives.key, archive.key));
  const [leased] = await tx
    .update(jobs)
    .set({
      status: 'leased',
      archiveFrom: archive?.sha256 ?? null,
      archiveBase: archive && homeOf(archive) !== job.archiveKey ? homeOf(archive) : null,
      nodeId,
      startedAt: now,
      leaseNo: job.leaseNo + 1,
      paidUntil,
      retryAt: null,
      expired: false,
      exhausted: false,
      chargedFreeMicro: slice.free,
      chargedPaidMicro: slice.paid,
    })
    .where(eq(jobs.id, job.id))
    .returning();
  return { job: { ...leased, paidUntil }, run, reports: earlier, archive };
}

/** The key a job's archive has under the earlier verifier whose archives its run reuses (issue #41), if any. */
function reusedKeyOf(run: Run, job: Job, reports: StepReport[]): string | null {
  const step = planOf(run, reports).steps.find((s) => s.group === job.group && s.outputs.some((o) => o.grows));
  return step ? reusedKey(run, step, reports) : null;
}

/** How a job started from another key's archive, for `growArchive`. */
function reusedBy(job: Job, checked: boolean): Reused | undefined {
  return job.archiveBase ? { base: job.archiveBase, checked } : undefined;
}

/**
 * Ends a job with what an earlier run made of its group, if that is there: no node runs it, and nobody pays,
 * as whoever was first paid for it. Returns its reports. The caller holds the run, its open jobs and its
 * wallet, and has made sure nobody adds to its archive (`archiveFree`).
 */
async function fromEarlier(
  tx: Tx,
  run: Run,
  job: Job,
  earlier: StoredReport[],
  now: Date,
): Promise<StoredReport[] | null> {
  const key = groupKey(run, planOf(run, earlier), job.group, earlier);
  let made = key ? await resultsOf(tx, key, now) : null;
  if (key && made) {
    await tx.update(results).set({ usedAt: now }).where(eq(results.key, key));
  } else {
    const whole = await wholeArchive(tx, run, job, earlier, now);
    made = whole && [whole];
  }
  if (!made) return null;
  await tx.update(jobs).set({ status: 'done', endedAt: now }).where(eq(jobs.id, job.id));
  for (const r of made) {
    await tx
      .update(steps)
      .set({ report: r })
      .where(and(eq(steps.runId, run.id), eq(steps.name, r.step)));
  }
  return made;
}

/**
 * Of jobs just queued, ends those that earlier runs made already (`fromEarlier`). Returns their reports.
 * The caller holds the run.
 */
async function fromEarlierAll(
  tx: Tx,
  run: Run,
  queued: Job[],
  earlier: StoredReport[],
  now: Date,
): Promise<StoredReport[]> {
  if (queued.length === 0) return [];
  // In the order of every other lock: open jobs and wallet before results and archives.
  await lockOpenJobs(tx, run.id);
  await lockWallet(tx, run.accountId, now);
  const made: StoredReport[] = [];
  for (const job of queued) {
    // One that waits for its archive is ended when it is leased, or by `settleHits`.
    if (!(await archiveFree(tx, job))) continue;
    made.push(...((await fromEarlier(tx, run, job, earlier, now)) ?? []));
  }
  return made;
}

/** What a node would report of a job whose archive has all that is wanted: nothing is left to run. */
async function wholeArchive(
  tx: Tx,
  run: Run,
  job: Job,
  earlier: StoredReport[],
  now: Date,
): Promise<StoredReport | null> {
  if (!job.archiveKey) return null;
  const own = planOf(run, earlier).steps.filter((s) => s.group === job.group);
  const [step] = own;
  const wants = step?.item?.wants ?? [];
  if (own.length !== 1 || wants.length === 0) return null;
  const archive = await archiveOf(tx, job.archiveKey);
  const has = new Set(archive?.has);
  if (!archive || !wants.every((w) => has.has(w))) return null;
  // Saved half way once, it isn't any more.
  const complete = archive.complete || isShared(step);
  await tx.update(archives).set({ usedAt: now, complete }).where(eq(archives.key, archive.key));
  // Where later steps read it, if its object is another key's (issue #41).
  await tx.update(jobs).set({ archiveFrom: archive.sha256, archiveBase: archive.base }).where(eq(jobs.id, job.id));
  const output = { name: step.outputs[0].name, sha256: archive.sha256, bytes: Number(archive.bytes), has: [] };
  return { step: step.name, end: { kind: 'exited', code: 0 }, outputs: [output] };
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

/**
 * How long a job can go on as things are, with the account's other jobs. Only
 * an estimate: a top-up, or another job, changes it.
 */
export async function affordableMs(database: Db, jobId: string, now: Date = new Date()): Promise<number> {
  const [job] = await database.select().from(jobs).where(eq(jobs.id, jobId));
  if (!job?.paidUntil) return 0;
  const [wallet] = await database.select().from(wallets).where(eq(wallets.accountId, job.accountId));
  const [busy] = await database
    .select({ price: sql<string>`coalesce(sum(${jobs.pricePerHourMicro}), 0)` })
    .from(jobs)
    .where(and(eq(jobs.accountId, job.accountId), eq(jobs.status, 'leased')));
  const price = BigInt(busy.price);
  const free = wallet ? refilled(wallet.freeMicro, wallet.freeAt, now).free : 0n;
  const balance = wallet ? free + wallet.paidMicro + wallet.creditLimitMicro : 0n;
  const ahead = Math.max(0, job.paidUntil.getTime() - now.getTime());
  return ahead + (price > 0n ? Number((balance * 3_600_000n) / price) : 0);
}

/**
 * The job ran to its end. Refunds the time it didn't use, then starts the
 * groups that waited for it, or ends the run. `again`: the reports made no
 * sense, so it is run again. `lost`: the lease isn't this node's any more.
 * `tails`: the end of the logs of steps that ran submitted code and failed, by step, read by the caller (#313).
 */
export async function report(
  database: Db,
  jobId: string,
  leaseNo: number,
  reports: StepReport[],
  options: QueueOptions & { tails?: Record<string, string> } = {},
): Promise<'done' | 'again' | 'lost'> {
  const now = options.now ?? new Date();
  const tails = options.tails ?? {};
  // What the node said, and what the platform read of its logs: the verdict tells it (`decide`).
  const told: StoredReport[] = reports.map((r) => (Object.hasOwn(tails, r.step) ? { ...r, tail: tails[r.step] } : r));
  return database.transaction(async (tx) => {
    const run = await lockRunOf(tx, jobId);
    const job = run && (await toReport(tx, jobId, leaseNo));
    if (!run || run.status !== 'running' || !job) return 'lost';
    // Before results and archives: going on may take from them, and lock the wallet then (`advance`).
    await lockWallet(tx, job.accountId, now);
    const earlier = await reportsOf(tx, run.id);
    const entry = planOf(run, earlier);
    const why = problem(entry, job.group, earlier, reports);
    if (why) {
      console.error(JSON.stringify({ level: 'error', msg: 'unusable reports', job: jobId, why }));
      // A lease that ran out was counted then, and is queued again already.
      if (job.expired) return 'again';
      await ourFailure(tx, run, job, now, 'node');
      return 'again';
    }
    // It wasn't lost after all.
    const ended = { endedAt: now, paidUntil: null, retryAt: null, expired: false, failedOn: [] };
    if (job.expired) {
      // Then it isn't free either, as far as there is money.
      await charge(tx, job.accountId, job.refundedMicro, job.id, now);
      await tx
        .update(jobs)
        .set({ failures: job.failures - 1, refundedMicro: 0n })
        .where(eq(jobs.id, job.id));
    }
    await giveBackAbove(tx, run, job, unusedWorth(job, now), now);
    const partOf = (r: StepReport | undefined) => r?.outputs.find((o) => o.has);
    const stopped = reports.find((r) => r.end.kind === 'limit' && r.end.limit === 'quota');
    if (stopped) {
      const part = partOf(stopped);
      if (part && job.archiveKey) {
        await growArchive(tx, job.archiveKey, job.archiveFrom, part, now, false, reusedBy(job, false));
      }
      await countFailures(tx, job, false, now);
      await tx
        .update(jobs)
        .set({ status: 'done', ...ended })
        .where(eq(jobs.id, job.id));
      await finish(tx, run, { outcome: 'quota_exhausted' }, now);
      return 'done';
    }
    const half = partOf(reports.find((r) => r.end.kind === 'exited' && r.end.code === AGAIN));
    const halfBytes = job.halfBytes + BigInt(half?.bytes ?? 0);
    if (
      half &&
      job.archiveKey &&
      half.sha256 !== job.archiveFrom &&
      job.leaseNo <= MAX_HALVES &&
      halfBytes <= MAX_RUN_ARCHIVE_BYTES
    ) {
      await growArchive(tx, job.archiveKey, job.archiveFrom, half, now, false, reusedBy(job, false));
      await countFailures(tx, job, true, now);
      await tx
        .update(jobs)
        .set({
          status: 'queued',
          halfBytes,
          // Behind what waits by now.
          seq: sql`nextval(pg_get_serial_sequence('verify.jobs', 'seq'))`,
          paidUntil: null,
          retryAt: null,
          expired: false,
          failedOn: [],
          exhausted: false,
          chargedFreeMicro: 0n,
          chargedPaidMicro: 0n,
        })
        .where(eq(jobs.id, job.id));
      return 'done';
    }
    await tx
      .update(jobs)
      .set({ status: 'done', ...ended })
      .where(eq(jobs.id, job.id));
    for (const r of told) {
      const grown = r.outputs.find((o) => o.has);
      const step = entry.steps.find((s) => s.name === r.step);
      if (grown && step && job.archiveKey) {
        const hasAll = step.item?.wants.every((w) => grown.has?.includes(w)) ?? false;
        const complete = isShared(step) && ranWell(r) && hasAll;
        await growArchive(tx, job.archiveKey, job.archiveFrom, grown, now, complete, reusedBy(job, ranWell(r)));
      }
      // What an archive has is kept with the archive.
      const kept = { ...r, outputs: r.outputs.map((o) => (o.has ? { ...o, has: [] } : o)) };
      await tx
        .update(steps)
        .set({ report: kept })
        .where(and(eq(steps.runId, run.id), eq(steps.name, r.step)));
    }
    const ran = entry.steps.filter((s) => s.group === job.group).length === reports.length && reports.every(ranWell);
    await countFailures(tx, job, ran, now);
    const key = ran ? groupKey(run, entry, job.group, earlier) : null;
    if (key) await keepResults(tx, key, run.id, reports, now);
    await advance(tx, run, [...earlier, ...told], now);
    return 'done';
  });
}

function ranWell(r: StepReport): boolean {
  return r.end.kind === 'exited' && r.end.code === 0;
}

/**
 * Starts what can start now, or ends the run. What earlier runs made already is taken at once, and
 * the run goes on from there, until a job needs a node (#274).
 */
async function advance(tx: Tx, run: Run, reports: StoredReport[], now: Date): Promise<void> {
  let all = reports;
  // Each turn ends at least one job, so this ends.
  for (;;) {
    const after = planOf(run, all);
    const rejected = rejection(after, all);
    if (rejected) return finish(tx, run, { outcome: 'ran', ...rejected }, now);
    const made = await tx.select({ group: jobs.group, status: jobs.status }).from(jobs).where(eq(jobs.runId, run.id));
    const asked = await tx
      .select({ name: steps.name, report: steps.report })
      .from(steps)
      .where(and(eq(steps.runId, run.id), isNull(steps.jobId)));
    const fetched = after.fetches
      .map((f) => ({ group: fetchGroup(f.name), row: asked.find((a) => a.name === f.name) }))
      .filter((f) => f.row);
    const begun = [...made.map((j) => j.group), ...fetched.map((f) => f.group)];
    const over = [
      ...made.filter((j) => j.status === 'done').map((j) => j.group),
      ...fetched.filter((f) => f.row?.report).map((f) => f.group),
    ];
    const next = nextGroups(after, all, over, begun);
    const queued = await queueGroups(tx, run, after, all, next, now);
    if (next.length === 0 && over.length === begun.length) {
      return finish(tx, run, { outcome: 'ran', ...decide(after, all) }, now);
    }
    const taken = await fromEarlierAll(tx, run, queued, all, now);
    if (taken.length === 0) return;
    all = [...all, ...taken];
  }
}

/** How long one look for jobs that earlier runs made by now may take; the rest waits for the next. */
const SETTLE_HITS_MS = 20_000;

/**
 * Ends queued jobs that what earlier runs made covers by now, and goes on with their runs, without a node
 * (#274): a job that was queued while another run made the same, or added to the archive it wants. Right
 * after a job adds to an archive, for the jobs that wait for it (`archiveKey`); and every minute for all,
 * before machines are started for what waits. Safe to repeat. Returns how many runs went on.
 */
export async function settleHits(
  database: Db,
  options: { now?: Date; budgetMs?: number; archiveKey?: string } = {},
): Promise<number> {
  const until = Date.now() + (options.budgetMs ?? SETTLE_HITS_MS);
  const waiting = await database
    .select({ runId: jobs.runId })
    .from(jobs)
    .innerJoin(runs, eq(runs.id, jobs.runId))
    .where(
      and(
        eq(jobs.status, 'queued'),
        eq(runs.status, 'running'),
        options.archiveKey ? eq(jobs.archiveKey, options.archiveKey) : undefined,
        // Without its archive, a job that adds to one has nothing to take.
        sql`(${jobs.archiveKey} is null or exists (select 1 from ${archives} a where a.key = ${jobs.archiveKey}))`,
      ),
    )
    .groupBy(jobs.runId)
    .orderBy(sql`min(${jobs.seq})`);
  let went = 0;
  for (const { runId } of waiting) {
    if (Date.now() > until) break;
    const now = options.now ?? new Date();
    const done = await isolated(`run ${runId}`, () =>
      database.transaction(async (tx) => {
        // One a node is leasing from or reporting to right now is left to it.
        const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update', { skipLocked: true });
        if (run?.status !== 'running' || !(await tryLockOpenJobs(tx, runId))) return false;
        const queued = await tx
          .select()
          .from(jobs)
          .where(and(eq(jobs.runId, runId), eq(jobs.status, 'queued')))
          .orderBy(asc(jobs.seq));
        const earlier = await reportsOf(tx, runId);
        const taken = await fromEarlierAll(tx, run, queued, earlier, now);
        if (taken.length === 0) return false;
        await advance(tx, run, [...earlier, ...taken], now);
        return true;
      }),
    );
    if (done) went++;
  }
  return went;
}

/** Goes on with the runs, or the run of one job, whose repositories are all there. Safe to repeat. Returns how many. */
export async function settleFetches(database: Db, now: Date = new Date(), jobId?: string): Promise<number> {
  const waiting = await database
    .select({ runId: steps.runId, name: steps.name })
    .from(steps)
    .innerJoin(runs, eq(runs.id, steps.runId))
    .where(
      and(
        isNull(steps.jobId),
        isNull(steps.report),
        eq(runs.status, 'running'),
        jobId ? sql`${runs.id} = (select j.run_id from ${jobs} j where j.id = ${jobId})` : undefined,
      ),
    );
  let went = 0;
  for (const { runId, name } of waiting) {
    const done = await isolated(`run ${runId}`, () =>
      database.transaction(async (tx) => {
        const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
        if (run?.status !== 'running') return false;
        const [row] = await tx
          .select()
          .from(steps)
          .where(and(eq(steps.runId, runId), eq(steps.name, name)));
        if (!row || row.report) return false;
        const earlier = await reportsOf(tx, runId);
        const reports = await settled(tx, run, name, earlier, now);
        if (!reports) return false;
        for (const r of reports) {
          await tx
            .insert(steps)
            .values({ runId, name: r.step, report: r })
            .onConflictDoUpdate({ target: [steps.runId, steps.name], set: { report: r } });
        }
        await advance(tx, run, [...earlier, ...reports], now);
        return true;
      }),
    );
    if (done) went++;
  }
  return went;
}

/** Why a node couldn't run a job, as it says (`/failed`). */
export type FailureCause = 'bad_copy' | 'no_room' | 'error';

/**
 * The node couldn't run the job: tried again, and free the first time. A node without the disk for
 * it (`no_room`) says so only before any step of the lease ran (the executor's `after_a_step`), so
 * that is ours alone and nothing of the lease is charged. The node is counted as for any failure
 * once the job ends well elsewhere, so one whose disk stays full is benched. Repeated, it stalls
 * the run like any other.
 */
export async function failed(
  database: Db,
  jobId: string,
  leaseNo: number,
  options: QueueOptions & { badCopy?: { digest: string; sha256: string }; cause?: FailureCause } = {},
): Promise<boolean> {
  const now = options.now ?? new Date();
  return database.transaction(async (tx) => {
    const run = await lockRunOf(tx, jobId);
    const job = run && (await held(tx, jobId, leaseNo, now));
    if (!run || !job) return false;
    const { badCopy } = options;
    // Only of an image it was given.
    const own = planOf(run, []).steps.filter((s) => baseGroup(s.group) === baseGroup(job.group));
    if (badCopy && own.some((s) => digestOf(s.image) === badCopy.digest)) {
      // Not about the copy in use: out of date, or not true. Not its doing either, but another node goes first.
      const current = await copyAgain(tx, badCopy.digest, badCopy.sha256, now);
      await ourFailure(tx, run, job, now, current ? 'at_once' : 'other_copy');
      return true;
    }
    await ourFailure(tx, run, job, now, options.cause === 'no_room' ? 'no_room' : 'node');
    return true;
  });
}

/**
 * Ends leases that ran out. When the wallet was empty that ends the run;
 * otherwise the node was lost, which is our failure. Returns how many.
 */
export async function expire(database: Db, options: QueueOptions = {}): Promise<number> {
  const now = options.now ?? new Date();
  const over = and(eq(jobs.status, 'leased'), lte(jobs.paidUntil, now));
  const due = await database.select({ id: jobs.id }).from(jobs).where(over).orderBy(asc(jobs.paidUntil));
  let ended = 0;
  for (const { id } of due) {
    const done = await isolated(`job ${id}`, () =>
      database.transaction(async (tx) => {
        const run = await lockRunOf(tx, id);
        const [job] = await tx
          .select()
          .from(jobs)
          .where(and(eq(jobs.id, id), over))
          .for('update');
        if (!run || !job) return false;
        if (job.exhausted) {
          await tx.update(jobs).set({ status: 'done', endedAt: now, paidUntil: null }).where(eq(jobs.id, id));
          await finish(tx, run, { outcome: 'quota_exhausted' }, now);
        } else {
          await ourFailure(tx, run, job, now, 'expired');
        }
        return true;
      }),
    );
    if (done) ended++;
  }
  return ended;
}

/** Adds to what the cloud really cost this month. */
export async function recordCloudSpend(
  tx: Executor,
  micro: bigint,
  now: Date = new Date(),
  pool: 'compute' | 'fetch' = 'compute',
): Promise<void> {
  const fetchMicro = pool === 'fetch' ? micro : 0n;
  await tx
    .insert(cloudSpend)
    .values({ month: monthOf(now), spentMicro: micro, fetchMicro })
    .onConflictDoUpdate({
      target: cloudSpend.month,
      set: {
        spentMicro: sql`${cloudSpend.spentMicro} + ${micro}`,
        fetchMicro: sql`${cloudSpend.fetchMicro} + ${fetchMicro}`,
      },
    });
}

/** UTC, like the budget it caps. */
export function monthOf(now: Date): string {
  return now.toISOString().slice(0, 7);
}

async function lockRunOf(tx: Tx, jobId: string): Promise<Run | null> {
  const [found] = await tx.select({ runId: jobs.runId }).from(jobs).where(eq(jobs.id, jobId));
  if (!found) return null;
  const [run] = await tx.select().from(runs).where(eq(runs.id, found.runId)).for('update');
  await lockOpenJobs(tx, run.id);
  return run;
}

/** The same, if none of them is locked right now. */
async function tryLockOpenJobs(tx: Tx, runId: string): Promise<boolean> {
  const open = and(eq(jobs.runId, runId), inArray(jobs.status, ['queued', 'leased']));
  const [all] = await tx.select({ n: count() }).from(jobs).where(open);
  const locked = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(open)
    .orderBy(asc(jobs.id))
    .for('update', { skipLocked: true });
  return locked.length === all.n;
}

/** All of a run's open jobs, before any wallet: ending one may end the run and with it the others. */
async function lockOpenJobs(tx: Tx, runId: string): Promise<void> {
  await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.runId, runId), inArray(jobs.status, ['queued', 'leased'])))
    .orderBy(asc(jobs.id))
    .for('update');
}

/** The job, locked, if this lease still holds it. */
async function held(tx: Tx, jobId: string, leaseNo: number, now: Date): Promise<(Job & { paidUntil: Date }) | null> {
  const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for('update');
  if (!job || job.status !== 'leased' || job.leaseNo !== leaseNo) return null;
  if (!job.paidUntil || job.paidUntil <= now) return null;
  return { ...job, paidUntil: job.paidUntil };
}

/**
 * The job, locked, if this node may still say how it ended. A node that
 * couldn't reach us keeps what it has and reports it late: that is taken as
 * long as nobody else has the job.
 */
async function toReport(tx: Executor, jobId: string, leaseNo: number): Promise<Job | null> {
  const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for('update');
  return job && reportable(job, leaseNo) ? job : null;
}

export function reportable(job: Job, leaseNo: number): boolean {
  return job.leaseNo === leaseNo && (job.status === 'leased' || (job.status === 'queued' && job.expired));
}

export function planOf(run: Run, reports: StepReport[]): Plan {
  return plan(run.payload.manifest.entrypoints[run.entrypoint], reports);
}

export async function reportsOf(tx: Executor, runId: string): Promise<StoredReport[]> {
  const rows = await tx.select({ report: steps.report }).from(steps).where(eq(steps.runId, runId));
  return rows.flatMap((r) => r.report ?? []);
}

function chargedSum(job: Job): bigint {
  return job.chargedFreeMicro + job.chargedPaidMicro;
}

/** What the paid time still ahead is worth. Rounded down: never more than it cost. */
function unusedWorth(job: Job, now: Date): bigint {
  const ms = job.paidUntil ? Math.max(0, job.paidUntil.getTime() - now.getTime()) : 0;
  return (BigInt(ms) * job.pricePerHourMicro) / 3_600_000n;
}

/** Returns what was given back. */
async function giveBack(tx: Tx, job: Job, amount: bigint, now: Date): Promise<bigint> {
  const charged = { free: job.chargedFreeMicro, paid: job.chargedPaidMicro };
  const back = await refund(tx, job.accountId, amount, charged, job.id, now);
  await tx
    .update(jobs)
    .set({ chargedFreeMicro: charged.free - back.free, chargedPaidMicro: charged.paid - back.paid })
    .where(eq(jobs.id, job.id));
  return back.free + back.paid;
}

/**
 * Gives back up to `amount` of a job, but never so much that its run costs less than its minute:
 * a minute at the highest price of its jobs that were charged, whichever of them ends first.
 */
async function giveBackAbove(tx: Tx, run: Run, job: Job, amount: bigint, now: Date): Promise<void> {
  const [all] = await tx
    .select({
      micro: sql<string>`coalesce(sum(${jobs.chargedFreeMicro} + ${jobs.chargedPaidMicro}), 0)`,
      // Of the jobs that cost something: one cancelled before it started, or given back in full, didn't.
      price: sql<string>`coalesce(max(${jobs.pricePerHourMicro}) filter (where ${jobs.startedAt} is not null and ${jobs.chargedFreeMicro} + ${jobs.chargedPaidMicro} > 0), 0)`,
    })
    .from(jobs)
    .where(eq(jobs.runId, run.id));
  const spare = BigInt(all.micro) - priceOf(MIN_PAID_MS, BigInt(all.price));
  const most = spare < chargedSum(job) ? spare : chargedSum(job);
  if (most > 0n) await giveBack(tx, job, amount < most ? amount : most, now);
}

/**
 * The node failed the job, or a copy it was given was bad, or it said so of a copy that isn't the one in
 * use (`other_copy`), or it had no room for it, or its lease ran out.
 */
type Failure = 'node' | 'at_once' | 'other_copy' | 'no_room' | 'expired';

/**
 * A submission can make its own sandbox, or even its node, fail. So only the
 * first time is free, and only for a few jobs of an account per day.
 */
async function ourFailure(tx: Tx, run: Run, job: Job, now: Date, how: Failure): Promise<void> {
  // One failure of an account at a time, or many at once would each count none of the others.
  await lockWallet(tx, job.accountId, now);
  const since = new Date(now.getTime() - 86_400_000);
  const [recent] = await tx
    .select({ n: count() })
    .from(jobs)
    .where(and(eq(jobs.accountId, job.accountId), gt(jobs.failures, 0), gt(jobs.startedAt, since)));
  const free = job.failures === 0 && recent.n < FREE_FAILURES_PER_DAY;
  const most = priceOf(FREE_FAILURE_MS, job.pricePerHourMicro) + unusedWorth(job, now);
  const all = chargedSum(job);
  const owed = how === 'no_room' ? all : free ? (all < most ? all : most) : unusedWorth(job, now);
  const back = await giveBack(tx, job, owed, now);
  // Of a lost node nothing was left unused: what came back was for what ran.
  await retry(tx, run, job, now, how, how === 'expired' ? back : 0n);
}

/**
 * This node did the job, so its lease ended well. If the job ended well, it could do what those before
 * couldn't: their leases of it ended badly. Only that counts, for being benched and for what they say they
 * have: what fails everywhere may be the job's doing, and nobody must be able to take nodes away, nor turn
 * off what they have.
 */
async function countFailures(tx: Tx, job: Job, well: boolean, now: Date): Promise<void> {
  const failedHere = well ? job.failedOn : [];
  // In one order, after the wallet, as two reports may be about the same nodes.
  for (const id of [...new Set([...failedHere, ...(job.nodeId ? [job.nodeId] : [])])].sort()) {
    if (id === job.nodeId) {
      await tx
        .update(nodes)
        .set({ failures: 0, failedAt: null, endedWell: withEnd(true) })
        .where(eq(nodes.id, id));
    } else await countFailure(tx, id, now);
  }
}

async function countFailure(tx: Tx, nodeId: string, now: Date): Promise<void> {
  const old = new Date(now.getTime() - SICK_MS).toISOString();
  const [node] = await tx
    .update(nodes)
    .set({
      failures: sql`case when ${nodes.failedAt} > ${old}::timestamptz then ${nodes.failures} + 1 else 1 end`,
      failedAt: now,
      endedWell: withEnd(false),
    })
    .where(eq(nodes.id, nodeId))
    .returning();
  if (node?.failures === SICK_FAILURES) await tx.insert(outbox).values({ kind: 'node.failing', createdAt: now });
}

async function retry(tx: Tx, run: Run, job: Job, now: Date, how: Failure, refundedMicro: bigint): Promise<void> {
  const failures = job.failures + 1;
  const stalled = failures > MAX_RETRIES;
  const copy = how === 'at_once' || how === 'other_copy';
  const failedOn = !copy && job.nodeId ? [...new Set([...job.failedOn, job.nodeId])] : job.failedOn;
  // A copy that was bad isn't used again: any node can go on at once. After `other_copy`, any other node:
  // as after a failure, this one waits (`OTHER_NODE_MS`) and isn't waited for as warm.
  const retryAt =
    how === 'at_once' ? null : how === 'other_copy' ? now : new Date(now.getTime() + RETRY_MS * 2 ** (failures - 1));
  await tx
    .update(jobs)
    .set({
      status: stalled ? 'stalled' : 'queued',
      failures,
      paidUntil: null,
      exhausted: false,
      expired: how === 'expired',
      failedOn,
      refundedMicro,
      retryAt,
    })
    .where(eq(jobs.id, job.id));
  if (!stalled) return;
  await tx.update(runs).set({ status: 'stalled', endedAt: now }).where(eq(runs.id, run.id));
  await cancelRest(tx, run, now);
  await tx.insert(outbox).values({ kind: 'run.stalled', runId: run.id, createdAt: now });
}

/** Ends a run and whatever of it still waits or runs. */
async function finish(tx: Tx, run: Run, result: RunResultRow, now: Date): Promise<void> {
  await cancelRest(tx, run, now);
  if (result.outcome === 'ran' && result.verdict !== 'passed') {
    // If something in them was wrong, the next try shouldn't get it again.
    const from = (await reportsOf(tx, run.id)).flatMap((r) => r.from ?? []);
    await tx.delete(results).where(inArray(results.runId, [...new Set([run.id, ...from])]));
  }
  await tx.update(runs).set({ status: 'done', result, endedAt: now }).where(eq(runs.id, run.id));
  await tx.insert(outbox).values({ kind: 'run.done', runId: run.id, createdAt: now });
}

async function cancelRest(tx: Tx, run: Run, now: Date): Promise<void> {
  const rest = await tx
    .select()
    .from(jobs)
    .where(and(eq(jobs.runId, run.id), inArray(jobs.status, ['queued', 'leased'])))
    .orderBy(asc(jobs.id))
    .for('update');
  for (const job of rest) {
    if (job.status === 'leased') await giveBackAbove(tx, run, job, unusedWorth(job, now), now);
    await tx.update(jobs).set({ status: 'cancelled', endedAt: now, paidUntil: null }).where(eq(jobs.id, job.id));
  }
}
