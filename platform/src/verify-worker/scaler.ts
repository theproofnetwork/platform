import { randomUUID } from 'node:crypto';
import { and, count, eq, gte, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { cloudSpend, fetches, images, jobs, nodes, outbox, pools } from '@/db/verify-schema';
import type { Resources } from '@/lib/contract';
import {
  FETCH_CAP_MICRO,
  monthOf,
  PLATFORM_CAP_MICRO,
  recordCloudSpend,
  SICK_FAILURES,
  SICK_MS,
} from '@/server/compute/queue';
import type { Db, Executor } from '@/server/ledger';
import { isolated } from '@/server/compute/isolated';
import { leasable } from '@/server/compute/fetches';
import { registerNode } from './app';
import type { Provider } from './aws';

/**
 * Keeps as many machines as there is work for, and none without. Machines end
 * themselves when idle; this starts them, books what they really cost, and
 * removes any that shouldn't be there. Called every minute.
 */

/** What a pool is made of. */
export interface PoolConfig {
  pool: 'compute' | 'fetch';
  type: string;
  capacity: Resources;
  pricePerHourMicro: bigint;
  /** The most machines at once when `verify.pools` has no row for the pool. */
  max: number;
}

/** At most this many machines per pool, whatever a setting or `verify.pools` says: a typo can't start a fleet. */
export const MAX_MACHINES = 20;

/** The most machines a pool may run now: its row in `verify.pools` (#255), else its setting, never above the ceiling. */
export async function maxNodes(db: Executor, pool: PoolConfig): Promise<number> {
  const [row] = await db.select({ max: pools.maxNodes }).from(pools).where(eq(pools.pool, pool.pool));
  return Math.min(row?.max ?? pool.max, MAX_MACHINES);
}

export interface ScalerOptions {
  db: Db;
  provider: Provider;
  pools: PoolConfig[];
  /** The script a machine runs: downloads the executor and starts it with this token. */
  userData: (pool: 'compute' | 'fetch', token: string) => string | Promise<string>;
  /** The executor in it. */
  bundle?: string;
  platformCapMicro?: bigint;
  now?: Date;
}

/** A machine that hasn't asked for work this long after it started is broken. */
const BOOT_MS = 10 * 60_000;
/** A machine leases nothing any more at this age; its token ends then too. */
export const MAX_AGE_MS = 6 * 3_600_000;
/** And is removed at this one, whatever it does. Longer than any wallet's worth of compute. */
const REMOVE_AFTER_MS = 12 * 3_600_000;
/** After a machine that never came up, wait this long before the next. */
const BACKOFF_MS = 10 * 60_000;

/**
 * A start that never finished (#305): its node has no instance and was ended by `reconcile`, which found no machine
 * for it, not at once by `grow` because the cloud refused it. The call itself was lost (on Workers, cancelled with
 * the invocation that made it), so no machine was made, and waiting before the next protects nothing.
 */
function lostStart(node: typeof nodes.$inferSelect): boolean {
  return node.instanceId === null && node.endedAt?.getTime() !== node.startedAt?.getTime();
}

export interface Scaled {
  started: string[];
  removed: string[];
}

export async function scale(options: ScalerOptions): Promise<Scaled> {
  const now = options.now ?? new Date();
  const machines = await options.provider.list();
  const removed = await reconcile(options, machines, now);
  await warnOfSpend(options.db, options.platformCapMicro ?? PLATFORM_CAP_MICRO, now);
  return { started: await wake({ ...options, now }), removed };
}

/** Tells operators once a month that half of the cap is spent. */
async function warnOfSpend(db: Db, cap: bigint, now: Date): Promise<void> {
  await db.transaction(async (tx) => {
    const [told] = await tx
      .update(cloudSpend)
      .set({ alarmedAt: now })
      .where(
        and(eq(cloudSpend.month, monthOf(now)), isNull(cloudSpend.alarmedAt), gte(cloudSpend.spentMicro, cap / 2n)),
      )
      .returning();
    if (told) await tx.insert(outbox).values({ kind: 'spend.half', createdAt: now });
  });
}

/** Work waits this long without a machine asking for any: operators must look. */
const STUCK_MS = 15 * 60_000;
/** They are told this often. */
const REMIND_MS = 6 * 3_600_000;

/** Tells operators that nothing runs what waits, whatever the reason is. */
export async function warnOfStuck(db: Db, now: Date): Promise<void> {
  const since = new Date(now.getTime() - STUCK_MS);
  const idle = async (pool: 'compute' | 'fetch') => {
    const [seen] = await db
      .select({ n: count() })
      .from(nodes)
      .where(and(eq(nodes.pool, pool), gte(nodes.lastSeenAt, since)));
    return seen.n === 0;
  };
  const [jobsWait] = await db
    .select({ n: count() })
    .from(jobs)
    .where(and(eq(jobs.status, 'queued'), lt(jobs.createdAt, since)));
  const [running] = await db
    .select({ n: count() })
    .from(jobs)
    .where(and(eq(jobs.status, 'leased'), gte(jobs.paidUntil, now)));
  const [fetchesWait] = await db
    .select({ n: count() })
    .from(fetches)
    .where(and(leasable(now), lt(fetches.createdAt, since)));
  const stuck =
    (jobsWait.n > 0 && running.n === 0 && (await idle('compute'))) || (fetchesWait.n > 0 && (await idle('fetch')));
  if (!stuck) return;
  const [told] = await db
    .select({ n: count() })
    .from(outbox)
    .where(and(eq(outbox.kind, 'queue.stuck'), gte(outbox.createdAt, new Date(now.getTime() - REMIND_MS))));
  if (told.n === 0) await db.insert(outbox).values({ kind: 'queue.stuck', createdAt: now });
}

/** Starts machines for what waits now, between two looks at everything. */
export async function wake(options: ScalerOptions): Promise<string[]> {
  const now = options.now ?? new Date();
  const started: string[] = [];
  for (const pool of options.pools) started.push(...(await grow(options, pool, now)));
  return started;
}

/** Books costs, and ends machines that are gone, broken, too old or not ours to keep. */
async function reconcile(options: ScalerOptions, machines: Awaited<ReturnType<Provider['list']>>, now: Date) {
  const { db, provider } = options;
  const removed: string[] = [];
  const alive = new Map(machines.map((m) => [m.instanceId, m]));
  const open = await db
    .select()
    .from(nodes)
    .where(and(isNotNull(nodes.startedAt), isNull(nodes.endedAt)));
  const known = new Set<string>();
  for (const node of open) {
    const started = node.startedAt ?? now;
    // An answer that got lost: the machine carries its node's name.
    const instanceId = node.instanceId ?? machines.find((m) => m.nodeId === node.id)?.instanceId ?? null;
    if (instanceId) known.add(instanceId);
    const age = now.getTime() - started.getTime();
    const running = instanceId !== null && alive.has(instanceId);
    const broken = node.lastSeenAt === null && age > BOOT_MS;
    const over = broken || age > REMOVE_AFTER_MS;
    // A machine takes a moment to show up after it was started.
    const gone = !running && age > 2 * 60_000;
    let ending = false;
    if (running && over) {
      // Its cost is booked even when this fails; it is tried again next time.
      ending = (await isolated(instanceId, async () => (await provider.terminate(instanceId), true))) ?? false;
      if (ending) removed.push(instanceId);
    }
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(nodes).where(eq(nodes.id, node.id)).for('update');
      if (!row || row.endedAt) return;
      const from = row.accountedUntil ?? started;
      const ms = Math.max(0, now.getTime() - from.getTime());
      if (instanceId && row.pricePerHourMicro && ms > 0) {
        await recordCloudSpend(tx, (BigInt(ms) * row.pricePerHourMicro + 3_599_999n) / 3_600_000n, now, node.pool);
      }
      const ended = gone || ending;
      await tx
        .update(nodes)
        .set({ instanceId, accountedUntil: now, ...(ended ? { endedAt: now, revokedAt: row.revokedAt ?? now } : {}) })
        .where(eq(nodes.id, node.id));
      // Nothing else tells of it: the call died before `grow` could log or end it (#305).
      if (gone && instanceId === null) {
        console.error(
          JSON.stringify({ level: 'error', msg: 'a node’s start never finished', nodeId: node.id, pool: node.pool }),
        );
      }
    });
  }
  for (const machine of machines) {
    if (known.has(machine.instanceId)) continue;
    const { instanceId } = machine;
    if (await isolated(instanceId, async () => (await provider.terminate(instanceId), true))) removed.push(instanceId);
  }
  return removed;
}

async function waitingForFetch(tx: Executor, now: Date): Promise<{ n: number }[]> {
  const [repositories] = await tx.select({ n: count() }).from(fetches).where(leasable(now));
  const [copies] = await tx.select({ n: count() }).from(images).where(eq(images.status, 'queued'));
  return [{ n: repositories.n + copies.n }];
}

/** It gets no jobs, so it does no work. */
function isSick(node: typeof nodes.$inferSelect, now: Date): boolean {
  return node.failures >= SICK_FAILURES && !!node.failedAt && now.getTime() - node.failedAt.getTime() < SICK_MS;
}

async function grow(options: ScalerOptions, pool: PoolConfig, now: Date): Promise<string[]> {
  const { db, provider } = options;
  const made = await db.transaction(async (tx) => {
    // One at a time: two ticks at once would each start machines for the same work.
    const { rows } = await tx.execute(sql`select pg_try_advisory_xact_lock(5005006) as ok`);
    if (!rows[0]?.ok) return [];
    const [spend] = await tx
      .select()
      .from(cloudSpend)
      .where(eq(cloudSpend.month, monthOf(now)));
    const cap = options.platformCapMicro ?? PLATFORM_CAP_MICRO;
    if (spend && spend.spentMicro >= cap) return [];
    if (spend && pool.pool === 'fetch' && spend.fetchMicro >= FETCH_CAP_MICRO) return [];
    const [work] =
      pool.pool === 'fetch'
        ? await waitingForFetch(tx, now)
        : await tx
            // What a node could lease now (#298), as `lease()` hands it out: jobs that share an archive go one at a
            // time, so they count once, and not at all while one of them is leased. Counting every queued job
            // started a spare node for each one waiting behind a long job, which polled idle until it was retired.
            .select({
              n: sql<number>`(count(*) filter (where ${jobs.archiveKey} is null) + count(distinct ${jobs.archiveKey}))::int`.mapWith(
                Number,
              ),
            })
            .from(jobs)
            .where(
              and(
                eq(jobs.status, 'queued'),
                sql`(${jobs.resources}->>'cpus')::int <= ${pool.capacity.cpus}`,
                sql`(${jobs.resources}->>'memoryMb')::int <= ${pool.capacity.memoryMb}`,
                sql`(${jobs.resources}->>'diskMb')::int <= ${pool.capacity.diskMb}`,
                sql`not exists (select 1 from ${jobs} other where other.archive_key = ${jobs.archiveKey} and other.status = 'leased')`,
              ),
            );
    const mine = await tx
      .select()
      .from(nodes)
      .where(and(eq(nodes.pool, pool.pool), isNotNull(nodes.startedAt)));
    // A machine made that never asked for work, or a start the cloud refused. Not a start that never finished: it
    // made no machine, and the node it left counted as working until `reconcile` ended it (#305).
    const broken = mine.some(
      (n) => n.endedAt && n.lastSeenAt === null && now.getTime() - n.endedAt.getTime() < BACKOFF_MS && !lostStart(n),
    );
    if (broken) return [];
    const open = mine.filter((n) => !n.endedAt);
    // An old one leases nothing any more, but it still runs, and counts.
    const working = open.filter(
      (n) =>
        n.cpus === pool.capacity.cpus &&
        !isSick(n, now) &&
        n.bundle === (options.bundle ?? null) &&
        now.getTime() - (n.startedAt ?? now).getTime() < MAX_AGE_MS,
    );
    const wanted = Math.min(work.n - working.length, (await maxNodes(tx, pool)) - open.length);
    const ids: { id: string; token: string }[] = [];
    for (let i = 0; i < wanted; i++) {
      const id = `${pool.pool}-${randomUUID()}`;
      const token = await registerNode(
        tx as unknown as Db,
        id,
        new Date(now.getTime() + MAX_AGE_MS),
        pool.capacity,
        pool.pool,
      );
      await tx
        .update(nodes)
        .set({
          bundle: options.bundle ?? null,
          startedAt: now,
          accountedUntil: now,
          pricePerHourMicro: pool.pricePerHourMicro,
        })
        .where(eq(nodes.id, id));
      ids.push({ id, token });
    }
    return ids;
  });
  const started: string[] = [];
  for (const { id, token } of made) {
    try {
      const instanceId = await provider.start(pool.type, id, await options.userData(pool.pool, token));
      await db.update(nodes).set({ instanceId }).where(eq(nodes.id, id));
      started.push(instanceId);
    } catch (err) {
      console.error(
        JSON.stringify({ level: 'error', msg: 'a node could not be started', pool: pool.pool, error: String(err) }),
      );
      // Counts as broken, so the next one waits. Ended when it was started: that is how a refusal is told from a
      // start that never finished (`lostStart`).
      await db.update(nodes).set({ endedAt: now, revokedAt: now }).where(eq(nodes.id, id));
    }
  }
  return started;
}

export interface BootConfig {
  workerUrl: string;
  /** The executor, gVisor and crane as one archive, and its hash. */
  bundleUrl: string;
  bundleSha256: string;
  idleSeconds: number;
  /** A service token for Cloudflare Access, if it is in front of the Worker. */
  access?: { id: string; secret: string };
}

/** The script. Values are checked, because they end up in a shell. */
export function bootScript(config: BootConfig, pool: 'compute' | 'fetch', token: string): string {
  for (const [value, shape] of [
    [config.workerUrl, /^https:\/\/[a-z0-9.-]+$/],
    [config.bundleUrl, /^https:\/\/[A-Za-z0-9.\-_/?&=%]+$/],
    [config.bundleSha256, /^[0-9a-f]{64}$/],
    [token, /^[A-Za-z0-9_-]+$/],
    [String(config.idleSeconds), /^[0-9]+$/],
    [config.access?.id ?? 'x', /^[A-Za-z0-9.]+$/],
    [config.access?.secret ?? 'x', /^[A-Za-z0-9_-]+$/],
  ] as const) {
    if (!shape.test(value)) throw new Error('not a boot value');
  }
  return `#!/bin/bash
# Whatever happens below, the machine ends itself.
shutdown -h +${Math.floor(REMOVE_AFTER_MS / 60_000)}
trap 'shutdown -h now' EXIT
set -e
mkdir -p /opt/px && cd /opt/px
curl -fsS --retry 5 -o node.tgz '${config.bundleUrl}'
echo '${config.bundleSha256}  node.tgz' | sha256sum -c
tar xzf node.tgz
(umask 077; echo '${token}' > token)
export EXECUTOR_URL='${config.workerUrl}' EXECUTOR_TOKEN_FILE=/opt/px/token EXECUTOR_MODE=${pool}
export EXECUTOR_RUNSC=/opt/px/bin/runsc EXECUTOR_CRANE=/opt/px/bin/crane
export EXECUTOR_IDLE_EXIT_SECONDS=${config.idleSeconds} EXECUTOR_MAX_AGE_SECONDS=${MAX_AGE_MS / 1000 - 300}
${config.access ? `export EXECUTOR_ACCESS_ID='${config.access.id}' EXECUTOR_ACCESS_SECRET='${config.access.secret}'\n` : ''}/opt/px/bin/proofexchange-executor
`;
}
