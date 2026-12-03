import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { Manifest, Resources, StepReport } from '@/lib/contract';
import type { KeptReport, Verdict } from '@/lib/contract/verdict';

/** Inputs are keys in the snapshot store. `tree`: the hash of what a repository contains. */
export interface RunPayload {
  manifest: Manifest;
  params: Record<string, unknown>;
  inputs: Record<string, { key: string; sha256: string; tree?: string }>;
  /** What each group runs on. Filled in when the run starts. */
  resources: Record<string, Resources>;
  /**
   * The earlier verifier whose archives this run's jobs may start from, read-only (issue #41,
   * `compute/archive.ts`): its manifest gives the keys they have there.
   */
  reuses?: { verifierId: string; manifest: Manifest };
}

/**
 * `from`: the run whose outputs these are, if it isn't the step's own. `tail`: the end of its log, of a step that ran
 * submitted code and failed (`KeptReport`, #313).
 */
export type StoredReport = KeptReport & { from?: string };

export type FetchResult =
  | {
      sha256: string;
      bundleSha256: string;
      bytes: number;
      keptFile: string | null;
      lineCount?: number;
      /** The path of the commit's first submodule (#176); absent when it has none, or from a node from before it. */
      submodule?: string;
      /** The browsable copy (#148); absent from a node from before it. */
      sources?: { sha256: string; bytes: number };
    }
  | {
      error:
        | 'repository_unreachable'
        | 'commit_not_found'
        | 'submodules_not_supported'
        | 'repository_too_large'
        | 'snapshot_failed';
    };

export type RunResultRow = ({ outcome: 'ran' } & Verdict) | { outcome: 'quota_exhausted' };

/**
 * Everything the verification Worker owns: compute wallets (real money, in
 * micro-dollars), the job queue and the outbox. Its database role can write
 * here and nowhere else (`grants.ts`), so it can never move play money or
 * resolve a market (AGENTS.md
 * invariant 5). Account ids have no foreign key, for the same reason.
 */
export const verify = pgSchema('verify');

const micro = (name: string) => bigint(name, { mode: 'bigint' });
const at = (name: string) => timestamp(name, { withTimezone: true });

/** What an account can spend on compute. Every change has a `usage_entries` row. */
export const wallets = verify.table(
  'wallets',
  {
    accountId: uuid('account_id').primaryKey(),
    /** The free quota, refilled over time up to a cap, as of `freeAt` (`compute/wallet.ts`). */
    freeMicro: micro('free_micro').notNull(),
    freeAt: at('free_at').notNull(),
    /** Top-ups. Below zero only down to `-creditLimitMicro` (pay as you go). */
    paidMicro: micro('paid_micro')
      .notNull()
      .default(sql`0`),
    creditLimitMicro: micro('credit_limit_micro')
      .notNull()
      .default(sql`0`),
  },
  (t) => [
    check('wallets_free_not_negative', sql`${t.freeMicro} >= 0`),
    check('wallets_credit_not_negative', sql`${t.creditLimitMicro} >= 0`),
    check('wallets_within_credit', sql`${t.paidMicro} >= -${t.creditLimitMicro}`),
  ],
);

export const usageKind = verify.enum('usage_kind', ['refill', 'topup', 'charge', 'refund']);

/** Append-only. The sum of an account's rows is its wallet's balance. */
export const usageEntries = verify.table(
  'usage_entries',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    accountId: uuid('account_id').notNull(),
    kind: usageKind('kind').notNull(),
    freeMicro: micro('free_micro').notNull(),
    paidMicro: micro('paid_micro').notNull(),
    jobId: uuid('job_id'),
    /** Where it came from, e.g. a payment's id: the same one is never booked twice. */
    ref: text('ref'),
    createdAt: at('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('usage_entries_ref_key').on(t.kind, t.ref),
    index('usage_entries_account_idx').on(t.accountId, t.id),
  ],
);

export const jobStatus = verify.enum('job_status', ['queued', 'leased', 'done', 'stalled', 'cancelled']);

export const runStatus = verify.enum('run_status', ['running', 'done', 'stalled']);

/** One use of a verifier's entry point, such as judging a submission. */
export const runs = verify.table(
  'runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Who pays. */
    accountId: uuid('account_id').notNull(),
    /** What it is for, e.g. `submission:<id>`. One run each. */
    subject: text('subject').notNull(),
    entrypoint: text('entrypoint').notNull(),
    payload: jsonb('payload').$type<RunPayload>().notNull(),
    status: runStatus('status').notNull().default('running'),
    result: jsonb('result').$type<RunResultRow>(),
    createdAt: at('created_at').notNull(),
    endedAt: at('ended_at'),
  },
  (t) => [uniqueIndex('runs_subject_key').on(t.subject)],
);

/** A step of a run, and what a node reported about it. */
export const steps = verify.table(
  'steps',
  {
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id),
    name: text('name').notNull(),
    /** The unit that is leased. Today: all steps of one group. */
    jobId: uuid('job_id').references(() => jobs.id),
    report: jsonb('report').$type<StoredReport>(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.name] }), index('steps_job_idx').on(t.jobId)],
);

/** What a node leases: the steps of one group of a run. */
export const jobs = verify.table(
  'jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The queue's order. */
    seq: bigserial('seq', { mode: 'bigint' }).notNull(),
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id),
    group: text('group').notNull(),
    /** Who pays. */
    accountId: uuid('account_id').notNull(),
    resources: jsonb('resources').$type<Resources>().notNull(),
    pricePerHourMicro: micro('price_per_hour_micro').notNull(),
    status: jobStatus('status').notNull().default('queued'),
    /** Failures on our side so far. */
    failures: integer('failures').notNull().default(0),
    /** Rises with every lease; a report with an older number is refused. */
    leaseNo: integer('lease_no').notNull().default(0),
    nodeId: text('node_id'),
    /** Of `expired`: what was given back, because its node seemed lost. */
    refundedMicro: micro('refunded_micro')
      .notNull()
      .default(sql`0`),
    /** The nodes that failed it. If it ends well on another, it was their fault. */
    failedOn: text('failed_on').array().notNull().default([]),
    /** After a failure on our side: when it may be leased again. */
    retryAt: at('retry_at'),
    /** Its lease ran out, and nobody has leased it since: its node may still tell how it ended. */
    expired: boolean('expired').notNull().default(false),
    /** The compute is paid until here, and the lease is valid until here. */
    paidUntil: at('paid_until'),
    /** The wallet couldn't cover the next slice: the job ends at `paidUntil`. */
    exhausted: boolean('exhausted').notNull().default(false),
    /** What the current lease has charged, for refunds. */
    chargedFreeMicro: micro('charged_free_micro')
      .notNull()
      .default(sql`0`),
    chargedPaidMicro: micro('charged_paid_micro')
      .notNull()
      .default(sql`0`),
    createdAt: at('created_at').notNull(),
    startedAt: at('started_at'),
    endedAt: at('ended_at'),
    /** The archive it adds to. One job at a time does that. */
    archiveKey: text('archive_key'),
    /** The archive it was leased with. */
    archiveFrom: text('archive_from'),
    /**
     * Where that archive's object is kept, when not under `archive_key`: the key of an earlier verifier's archive
     * that it started from, read-only (issue #41). Null otherwise.
     */
    archiveBase: text('archive_base'),
    /** What it stored each time it stopped half way. */
    halfBytes: bigint('half_bytes', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    /** The digests of its steps' images, for a node that has them unpacked (`lease`). */
    images: text('images').array().notNull().default([]),
    /** The hashes of the directories it reads from earlier groups, which nodes keep unpacked. */
    reads: text('reads').array().notNull().default([]),
  },
  (t) => [
    uniqueIndex('jobs_group_key').on(t.runId, t.group),
    index('jobs_archive_idx').on(t.archiveKey, t.status),
    index('jobs_queue_idx').on(t.status, t.seq),
    check(
      'jobs_leased_is_paid',
      sql`${t.status} <> 'leased' or (${t.paidUntil} is not null and ${t.nodeId} is not null)`,
    ),
  ],
);

/** Outputs that are kept between runs and only grow (`compute/archive.ts`). */
export const archives = verify.table('archives', {
  key: text('key').primaryKey(),
  sha256: text('sha256').notNull(),
  bytes: bigint('bytes', { mode: 'bigint' }).notNull(),
  /** The files known to be in it, of those that were wanted. */
  has: jsonb('has').$type<string[]>().notNull(),
  usedAt: at('used_at').notNull(),
  /** When it last got anything. */
  madeAt: at('made_at').notNull().defaultNow(),
  /** It is of use to other runs, and once had all that was wanted. Others are kept for a short time only. */
  complete: boolean('complete').notNull().default(true),
  /**
   * Started from an earlier verifier's archive and added nothing to it (issue #41): its object is that one's, under
   * this key, which it only reads. Null when its object is its own, under `key`.
   */
  base: text('base'),
});

/** What groups of steps made, for runs that would make the same (`compute/archive.ts`). */
export const results = verify.table('results', {
  key: text('key').primaryKey(),
  /** The run that made it: its outputs are stored under it. */
  runId: uuid('run_id')
    .notNull()
    .references(() => runs.id),
  reports: jsonb('reports').$type<StepReport[]>().notNull(),
  madeAt: at('made_at').notNull(),
  usedAt: at('used_at').notNull(),
});

/** Objects nothing new refers to any more, and when they can go: runs that started before may still read them. */
export const staleObjects = verify.table('stale_objects', {
  key: text('key').primaryKey(),
  deleteAfter: at('delete_after').notNull(),
});

/** The repositories a run waits for. */
export const runFetches = verify.table(
  'run_fetches',
  {
    runId: uuid('run_id')
      .notNull()
      .references(() => runs.id),
    /** The fetch's name in the manifest. */
    step: text('step').notNull(),
    index: integer('index').notNull(),
    fetchId: uuid('fetch_id')
      .notNull()
      .references(() => fetches.id),
  },
  (t) => [primaryKey({ columns: [t.runId, t.step, t.index] }), index('run_fetches_fetch_idx').on(t.fetchId)],
);

/** What ended, for the web app to act on. Written with the job, in one transaction. */
export const outbox = verify.table(
  'outbox',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    kind: text('kind').notNull(),
    /** Of events about a run. */
    runId: uuid('run_id').references(() => runs.id),
    createdAt: at('created_at').notNull(),
    processedAt: at('processed_at'),
    /** That failed. Those with fewer go first. */
    tries: integer('tries').notNull().default(0),
  },
  (t) => [
    index('outbox_open_idx')
      .on(t.id)
      .where(sql`processed_at is null`),
  ],
);

/** A machine that may lease jobs. Only a hash of its token is stored. */
export const nodes = verify.table(
  'nodes',
  {
    id: text('id').primaryKey(),
    tokenSha256: text('token_sha256').notNull(),
    /** What it may lease. A fetch node has a network and never runs a verifier. */
    pool: text('pool').$type<'compute' | 'fetch'>().notNull().default('compute'),
    /** What it can give a job. */
    cpus: integer('cpus').notNull(),
    memoryMb: integer('memory_mb').notNull(),
    diskMb: integer('disk_mb').notNull(),
    expiresAt: at('expires_at').notNull(),
    revokedAt: at('revoked_at'),
    lastSeenAt: at('last_seen_at'),
    /** Jobs it failed that another node didn't, since it last ended one, and when the last one was. */
    failures: integer('failures').notNull().default(0),
    failedAt: at('failed_at'),
    /** Which executor it runs. */
    bundle: text('bundle'),
    /**
     * What it said it has, when it last asked for a job: unpacked images by digest, and unpacked
     * directories by hash. Only for choosing which job it gets; its inputs are checked anyway.
     */
    heldImages: text('held_images').array().notNull().default([]),
    heldTrees: text('held_trees').array().notNull().default([]),
    heldAt: at('held_at'),
    /**
     * How its last leases ended, the oldest first: true when it reported what it ran, false when
     * it failed a job (or had no room for it, or its lease ran out) that then ended well on another
     * node, as for `failures`. Only what it has unpacked counts on this (`lease`); at most `ENDS_KEPT`.
     */
    endedWell: boolean('ended_well').array().notNull().default([]),
    /** Machines the autoscaler started. Others, such as a developer's, have none of these. */
    instanceId: text('instance_id'),
    startedAt: at('started_at'),
    endedAt: at('ended_at'),
    pricePerHourMicro: micro('price_per_hour_micro'),
    /** Its cost is in `cloud_spend` up to here. */
    accountedUntil: at('accounted_until'),
  },
  (t) => [uniqueIndex('nodes_token_key').on(t.tokenSha256)],
);

export const fetchStatus = verify.enum('fetch_status', ['queued', 'leased', 'done', 'failed']);

/**
 * A repository at a commit, to be copied into the snapshot store by a fetch
 * node. One row per repository, commit and kept file: asking again is an
 * answer, not a second copy.
 */
export const fetches = verify.table(
  'fetches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigserial('seq', { mode: 'bigint' }).notNull(),
    accountId: uuid('account_id'),
    /** Asked for by a run. Those of challenges and submissions, which somebody waits for, go first. */
    forRun: boolean('for_run').notNull().default(false),
    repoUrl: text('repo_url').notNull(),
    commit: text('commit').notNull(),
    /** A file to return the content of, or ''. */
    keepFile: text('keep_file').notNull(),
    status: fetchStatus('status').notNull().default('queued'),
    /** Somebody waits for it, though it counts for a run. */
    wanted: boolean('wanted').notNull().default(false),
    /** How often it was tried again after it had failed. */
    retries: integer('retries').notNull().default(0),
    failures: integer('failures').notNull().default(0),
    leaseNo: integer('lease_no').notNull().default(0),
    leasedUntil: at('leased_until'),
    result: jsonb('result').$type<FetchResult>(),
    createdAt: at('created_at').notNull(),
    endedAt: at('ended_at'),
  },
  (t) => [
    uniqueIndex('fetches_what_key').on(t.repoUrl, t.commit, t.keepFile),
    index('fetches_queue_idx').on(t.status, t.seq),
  ],
);

/** How long nodes were busy with what an account asked for. Each time on its own, so a day is the last 24 hours. */
export const fetchUsage = verify.table(
  'fetch_usage',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    accountId: uuid('account_id').notNull(),
    forRun: boolean('for_run').notNull(),
    ms: integer('ms').notNull(),
    at: at('at').notNull(),
  },
  (t) => [index('fetch_usage_account_idx').on(t.accountId, t.at)],
);

/** Copies of verifiers' images (`compute/images.ts`). */
export const images = verify.table(
  'images',
  {
    /** Of the image in its registry. */
    digest: text('digest').primaryKey(),
    name: text('name').notNull(),
    status: fetchStatus('status').notNull().default('queued'),
    failures: integer('failures').notNull().default(0),
    /** Copies that weren't what the digest says. */
    bad: integer('bad').notNull().default(0),
    leaseNo: integer('lease_no').notNull().default(0),
    leasedUntil: at('leased_until'),
    /** Of the copy. Null though it is done: nodes take the image from its registry. */
    sha256: text('sha256'),
    bytes: bigint('bytes', { mode: 'bigint' }),
    error: text('error'),
    createdAt: at('created_at').notNull(),
    endedAt: at('ended_at'),
  },
  (t) => [index('images_queue_idx').on(t.status, t.createdAt)],
);

/** What the cloud really cost per month, including boot and idle time. The platform cap reads it. */
export const cloudSpend = verify.table('cloud_spend', {
  /** `2026-11` */
  month: text('month').primaryKey(),
  spentMicro: micro('spent_micro').notNull(),
  /** Of it, for fetch machines. */
  fetchMicro: micro('fetch_micro')
    .notNull()
    .default(sql`0`),
  /** Operators were told that half of the cap is spent. */
  alarmedAt: at('alarmed_at'),
});

/**
 * The most machines a pool runs at once (#255), set by operators against the database (`npm run pool:max`), so a
 * change needs no deploy and takes effect on the scaler's next tick. A pool without a row keeps the verification
 * Worker's setting (`MAX_COMPUTE_NODES`, `MAX_FETCH_NODES`). The scaler never goes above `MAX_MACHINES` whatever
 * this says. Lowering it only stops new starts: running machines end as they idle out or reach their maximum age.
 */
export const pools = verify.table(
  'pools',
  {
    pool: text('pool').$type<'compute' | 'fetch'>().primaryKey(),
    maxNodes: integer('max_nodes').notNull(),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('pools_pool_known', sql`${t.pool} in ('compute', 'fetch')`),
    check('pools_max_nodes_not_negative', sql`${t.maxNodes} >= 0`),
  ],
);

export type Job = typeof jobs.$inferSelect;
export type Wallet = typeof wallets.$inferSelect;
export type Run = typeof runs.$inferSelect;
