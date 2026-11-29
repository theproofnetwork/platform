import { z } from 'zod';
import { Cursor, Id, PageQuery, Timestamp, TimestampOrNull } from './schemas';

/**
 * The admin board's responses (issue #81): `GET /admin/backend…`. Admins only.
 * Nothing here carries a node's token or its hash, or any other secret.
 */

/** Compute money is real money and never play money: its own description, never `Micro`. */
export const UsdMicro = z
  .string()
  .regex(/^-?\d+$/)
  .meta({ description: 'Real money: micro-dollars (`1 USD` = 1,000,000), as a decimal string. Never play money.' });

const Bytes = z.number().int().min(0).meta({ description: 'Bytes.' });
const BytesOrNull = Bytes.nullable().meta({
  description: 'Bytes; null when it isn’t known (a snapshot taken by the web app itself, not by a fetch node).',
});
const Resources = z.object({ cpus: z.number().int(), memoryMb: z.number().int(), diskMb: z.number().int() });
const NodeId = z.string().meta({ description: 'A node’s id.' });

const AlarmKind = z.enum([
  'retries_exhausted',
  'half_of_cap_spent',
  'bad_image_copy',
  'node_failing',
  'queue_stuck',
  'outbox_stuck',
  'settle_failed',
  'resubmit_hold',
]);

export const AdminSubject = z
  .object({
    kind: z.enum(['submission', 'challenge', 'other']).meta({
      description: '`submission`: judging one. `challenge`: the verifier’s check of a challenge.',
    }),
    id: Id.nullable(),
    url: z.string().nullable().meta({
      description: 'Its page: a submission’s, or the problem of the oldest market on the challenge (null without one).',
    }),
  })
  .meta({ id: 'AdminSubject' });

const Snapshot = z.object({
  kind: z.enum(['challenge', 'submission']),
  id: Id,
  title: z.string().nullable().meta({ description: 'A challenge’s title; null for a submission.' }),
  status: z.string().nullable().meta({ description: 'A submission’s status; null for a challenge.' }),
  url: z.string().nullable(),
  repoUrl: z.string(),
  commit: z.string(),
  treeSha256: z.string(),
  bundleSha256: z.string().meta({ description: 'The git bundle’s sha256: its name in the snapshot store.' }),
  bytes: BytesOrNull,
  createdAt: Timestamp,
});

const SnapshotTotals = z.object({
  count: z.number().int().meta({ description: 'How many have a snapshot.' }),
  bundles: z.number().int().meta({ description: 'Distinct bundles among them.' }),
  bytes: Bytes.meta({ description: 'Of those whose size is known.' }),
  unknownSize: z.number().int(),
  latest: z.array(Snapshot).meta({ description: 'The five newest.' }),
});

const Alarm = z.object({
  kind: AlarmKind,
  event: z.string().meta({
    description: 'The outbox event it came with, e.g. `run.stalled`; `market.held` for `resubmit_hold`.',
  }),
  at: Timestamp,
  runId: Id.nullable(),
  subject: AdminSubject.nullable(),
});

const WaitingMarket = z.object({
  marketId: Id,
  url: z.string().meta({ description: 'The market’s problem page.' }),
  dueAt: Timestamp,
  submission: AdminSubject.meta({ description: 'The submission made in time that couldn’t finish.' }),
  since: Timestamp.meta({ description: 'When the market started to wait.' }),
  until: TimestampOrNull.meta({
    description:
      'When the wait ends and the market resolves NO unless the code passed by then; null when it no longer waits for a resubmission (one is running, or the wait is over and the market resolves on the next settling pass).',
  }),
  notifiedAt: TimestampOrNull.meta({
    description: 'When admins were mailed (`resubmit_hold`); null while that mail hasn’t gone out, which is retried.',
  }),
});

export const AdminOverview = z
  .object({
    at: Timestamp.meta({ description: 'When this was read.' }),
    nodes: z.object({
      active: z.number().int().meta({ description: 'Not ended, revoked or expired.' }),
      compute: z.number().int(),
      fetch: z.number().int(),
      benched: z.number().int().meta({ description: 'Get no jobs for now: they failed several that others did.' }),
    }),
    queue: z.object({
      jobsQueued: z.number().int(),
      jobsLeased: z.number().int(),
      jobsRetrying: z.number().int().meta({ description: 'Queued again after a failure on our side.' }),
      runsRunning: z.number().int(),
      runsWaiting: z
        .number()
        .int()
        .meta({ description: 'Running, with no job queued or leased: waiting for repositories.' }),
      runsStalled: z.number().int().meta({ description: 'In the last `sinceDays`.' }),
      runsDone: z.number().int().meta({ description: 'In the last `sinceDays`.' }),
      sinceDays: z.number().int(),
    }),
    archives: z.object({
      count: z.number().int(),
      complete: z.number().int().meta({ description: 'Of use to other runs.' }),
      bytes: Bytes,
      limitBytes: Bytes.meta({ description: 'Beyond it the least recently used go.' }),
    }),
    storage: z.object({
      challenges: SnapshotTotals,
      submissions: SnapshotTotals,
      runFetches: z.object({ count: z.number().int(), bytes: Bytes }).meta({
        description: 'Repositories runs asked for (dependencies), copied.',
      }),
      fetches: z.object({ queued: z.number().int(), leased: z.number().int(), failed: z.number().int() }),
      images: z.object({
        count: z.number().int(),
        done: z.number().int(),
        copying: z.number().int(),
        failed: z.number().int(),
        bytes: Bytes,
      }),
    }),
    health: z.object({
      outbox: z.object({
        open: z.number().int().meta({ description: 'Events the web app hasn’t handled yet.' }),
        oldestOpenAt: TimestampOrNull,
        stuck: z.number().int(),
        stuckAfterTries: z.number().int(),
        stuckEvents: z.array(
          z.object({
            id: z.string(),
            kind: z.string(),
            runId: Id.nullable(),
            tries: z.number().int(),
            createdAt: Timestamp,
          }),
        ),
      }),
      alarms: z.array(Alarm).meta({
        description:
          'Recent alarms, newest first, at most 20, of the last 7 days: from the outbox events that raise them, and `resubmit_hold` from the markets that started to wait for a resubmission. `settle_failed`, `market_held` (a stalled submission holds a market) and a submission whose repository wasn’t copied within a day aren’t recorded, so they aren’t here (they are mailed and logged).',
      }),
      waiting: z.array(WaitingMarket).meta({
        description:
          'Unresolved markets past their due date that waited, or still wait, for a submission that couldn’t finish to be submitted again (issue #85), newest first, at most 20.',
      }),
      budget: z.object({
        month: z.string().meta({ example: '2026-11' }),
        spentMicro: UsdMicro,
        fetchMicro: UsdMicro.meta({ description: 'Of it, for fetch machines.' }),
        capMicro: UsdMicro,
        fetchCapMicro: UsdMicro,
        freeQuotaEndsAtMicro: UsdMicro.meta({ description: 'Beyond this nothing new of the free quota is accepted.' }),
        halfAlarmedAt: TimestampOrNull,
      }),
    }),
  })
  .meta({ id: 'AdminOverview' });

export const AdminNode = z
  .object({
    id: NodeId,
    pool: z.enum(['compute', 'fetch']),
    state: z.enum(['busy', 'idle', 'benched', 'expired', 'revoked', 'ended']),
    benched: z.boolean(),
    resources: Resources,
    currentJob: z
      .object({
        id: Id,
        runId: Id,
        group: z.string(),
        leaseNo: z.number().int(),
        startedAt: TimestampOrNull,
        paidUntil: TimestampOrNull,
      })
      .nullable(),
    holds: z.object({
      leasedJobs: z.number().int(),
      jobsDone: z.number().int().meta({ description: 'Jobs it ended, in all.' }),
    }),
    failures: z.number().int(),
    failedAt: TimestampOrNull,
    lastSeenAt: TimestampOrNull.meta({ description: 'When it last asked for work or reported.' }),
    startedAt: TimestampOrNull.meta({ description: 'Of a machine the autoscaler started; null for others.' }),
    expiresAt: Timestamp,
    revokedAt: TimestampOrNull,
    endedAt: TimestampOrNull,
    bundle: z.string().nullable().meta({ description: 'The executor it runs.' }),
    instanceId: z.string().nullable(),
  })
  .meta({ id: 'AdminNode' });

export const AdminNodeList = z.object({ items: z.array(AdminNode), nextCursor: Cursor }).meta({ id: 'AdminNodeList' });
export const AdminNodeQuery = PageQuery.extend({
  state: z.enum(['active', 'all']).default('active'),
});

const RunOutcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('running') }),
  z.object({ kind: z.literal('stalled') }),
  z.object({ kind: z.literal('quota_exhausted') }),
  z.object({ kind: z.literal('verdict'), verdict: z.string(), reason: z.string() }),
]);

export const AdminJob = z
  .object({
    id: Id,
    status: z.enum(['queued', 'leased', 'done', 'stalled', 'cancelled']),
    group: z.string(),
    account: z.object({ id: Id, handle: z.string().nullable() }).meta({ description: 'Who pays.' }),
    subject: AdminSubject,
    resources: Resources,
    leaseNo: z.number().int().meta({ description: 'How often it was leased: its attempts.' }),
    failures: z.number().int().meta({ description: 'Failures on our side; after 3 retries the run stalls.' }),
    lastFailure: z.enum(['lease_expired', 'node_failed']).nullable().meta({
      description:
        'Why it last failed: `lease_expired`, its node went quiet; `node_failed`, the node said it couldn’t run it. Null without a failure.',
    }),
    failedOn: z.array(NodeId),
    nodeId: NodeId.nullable(),
    retryAt: TimestampOrNull,
    paidUntil: TimestampOrNull,
    quotaExhausted: z.boolean(),
    archiveKey: z.string().nullable().meta({ description: 'The archive it adds to.' }),
    chargedMicro: UsdMicro.meta({ description: 'What its current lease has charged.' }),
    createdAt: Timestamp,
    startedAt: TimestampOrNull,
    endedAt: TimestampOrNull,
    run: z.object({
      id: Id,
      entrypoint: z.string(),
      status: z.enum(['running', 'done', 'stalled']),
      outcome: RunOutcome,
      createdAt: Timestamp,
      endedAt: TimestampOrNull,
    }),
  })
  .meta({ id: 'AdminJob' });

export const AdminJobList = z.object({ items: z.array(AdminJob), nextCursor: Cursor }).meta({ id: 'AdminJobList' });
export const AdminJobQuery = PageQuery.extend({
  state: z.enum(['open', 'ended']).default('open').meta({
    description: '`open`: queued and leased, in the queue’s order. `ended`: of the last 7 days, newest first.',
  }),
});

export const AdminArchive = z
  .object({
    key: z.string(),
    bytes: Bytes,
    complete: z.boolean(),
    files: z.number().int().meta({ description: 'The files known to be in it, of those wanted.' }),
    runs: z.number().int().meta({ description: 'How many runs had a job that read or grew it.' }),
    growing: z.boolean().meta({ description: 'A job that adds to it is leased now.' }),
    createdAt: TimestampOrNull.meta({
      description: 'When the first job that added to it started: an archive has no creation time of its own.',
    }),
    usedAt: Timestamp,
    grownAt: Timestamp,
  })
  .meta({ id: 'AdminArchive' });

export const AdminArchiveList = z
  .object({ items: z.array(AdminArchive), nextCursor: Cursor })
  .meta({ id: 'AdminArchiveList' });

export const AdminSnapshot = Snapshot.meta({ id: 'AdminSnapshot' });
export const AdminSnapshotList = z
  .object({ items: z.array(AdminSnapshot), nextCursor: Cursor })
  .meta({ id: 'AdminSnapshotList' });
export const AdminSnapshotQuery = PageQuery.extend({
  kind: z.enum(['challenge', 'submission']).default('submission'),
});

export const AdminImage = z
  .object({
    digest: z.string(),
    name: z.string(),
    status: z.enum(['queued', 'leased', 'done', 'failed']),
    failures: z.number().int(),
    badCopies: z.number().int().meta({ description: 'Copies that weren’t what the digest says.' }),
    bytes: Bytes.nullable(),
    error: z.string().nullable(),
    leasedUntil: TimestampOrNull,
    createdAt: Timestamp,
    endedAt: TimestampOrNull,
  })
  .meta({ id: 'AdminImage' });

export const AdminImageList = z
  .object({ items: z.array(AdminImage), nextCursor: Cursor })
  .meta({ id: 'AdminImageList' });

export const AdminPageQuery = PageQuery;
