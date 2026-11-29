import { sql, type SQL } from 'drizzle-orm';
import { getDb } from '@/db';
import { problemPath, submissionPath } from '@/lib/paths';
import { ARCHIVES_MAX_BYTES } from './compute/archive';
import { checkOf } from './compute/challenge';
import { STUCK_TRIES } from './compute/outbox';
import { FETCH_CAP_MICRO, monthOf, PLATFORM_CAP_MICRO, reserveOf, SICK_FAILURES, SICK_MS } from './compute/queue';
import { submissionOf } from './compute/submission';
import type { Executor } from './ledger';
import { pageUrl } from './site';
import type { AlarmKind } from './verification/alarms';
import { resubmitWindows } from './verification/outcome';
import { decodeOffset, encodeOffset } from './views';

/**
 * The admin board (issue #81): what the verification backend is doing, read
 * for admins through `GET /api/v1/admin/backend…` and shown on `/admin`.
 *
 * Read only, as the web app's database role `app`: it may read the tables of
 * `verify` it needs (`db/grants.ts`), and of `verify.nodes` every column but
 * the token's hash. So nothing here may `select *` from `verify.nodes`, and
 * no query here writes.
 */

export interface AdminPageQuery {
  cursor?: string;
  limit: number;
}

export interface AdminPage<T> {
  items: T[];
  nextCursor: string | null;
}

/** How far back the board looks for alarms and for what ended. */
export const ALARM_DAYS = 7;
/** At most so many alarms and stuck events on the overview. */
export const OVERVIEW_ITEMS = 20;

type Row = Record<string, unknown>;

async function rows<T extends Row>(database: Executor, query: SQL): Promise<T[]> {
  const result = await database.execute(query);
  return result.rows as T[];
}

const date = (v: unknown): Date | null => (v === null || v === undefined ? null : new Date(v as string | Date));
const int = (v: unknown): number => Number(v ?? 0);
const intOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Offset paging: admin lists are short and change while one reads them, so keyset order buys nothing here. */
async function paged<T extends Row, U>(
  database: Executor,
  q: AdminPageQuery,
  query: (limit: number, offset: number) => SQL,
  map: (row: T) => U,
): Promise<AdminPage<U>> {
  const offset = decodeOffset(q.cursor);
  const found = await rows<T>(database, query(q.limit + 1, offset));
  const more = found.length > q.limit;
  return { items: found.slice(0, q.limit).map(map), nextCursor: more ? encodeOffset(offset + q.limit) : null };
}

// -- what a run is for --------------------------------------------------------

export interface Subject {
  kind: 'submission' | 'challenge' | 'other';
  /** The submission's or the challenge's id. */
  id: string | null;
  /** Its page: a submission's, or the problem of a market on the challenge. */
  url: string | null;
}

/** The pages of challenges, by id: the problem of their oldest market. */
async function challengePages(database: Executor, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const found = await rows<{ challenge_id: string; number: number; slug: string }>(
    database,
    sql`select distinct on (m.challenge_id) m.challenge_id, p.number, p.slug
        from markets m join problems p on p.id = m.problem_id
        where m.challenge_id in (${sql.join(
          ids.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
        order by m.challenge_id, m.created_at`,
  );
  return new Map(found.map((r) => [r.challenge_id, pageUrl(problemPath({ number: Number(r.number), slug: r.slug }))]));
}

async function subjectsOf(database: Executor, subjects: string[]): Promise<Map<string, Subject>> {
  const challengeIds = subjects.flatMap((s) => checkOf(s)?.challengeId ?? []);
  const pages = await challengePages(database, [...new Set(challengeIds)]);
  return new Map(
    subjects.map((s): [string, Subject] => {
      const submission = submissionOf(s);
      if (submission) return [s, { kind: 'submission', id: submission, url: pageUrl(submissionPath(submission)) }];
      const check = checkOf(s);
      if (check) return [s, { kind: 'challenge', id: check.challengeId, url: pages.get(check.challengeId) ?? null }];
      return [s, { kind: 'other', id: null, url: null }];
    }),
  );
}

// -- nodes --------------------------------------------------------------------

export type NodeState = 'busy' | 'idle' | 'benched' | 'expired' | 'revoked' | 'ended';

export interface NodeQuery extends AdminPageQuery {
  state: 'active' | 'all';
}

/** A node is active while it may lease: not ended, revoked or expired. */
const ACTIVE_NODE = sql`n.ended_at is null and n.revoked_at is null and n.expires_at > now()`;

export async function adminNodes(q: NodeQuery, database: Executor = getDb(), now = new Date()) {
  const sickSince = new Date(now.getTime() - SICK_MS);
  return paged(
    database,
    q,
    (limit, offset) => sql`
      -- Every column but token_sha256, which the app role can't read.
      select n.id, n.pool, n.cpus, n.memory_mb, n.disk_mb, n.expires_at, n.revoked_at, n.last_seen_at,
             n.failures, n.failed_at, n.bundle, n.instance_id, n.started_at, n.ended_at,
             (n.failures >= ${SICK_FAILURES} and n.failed_at > ${sickSince}) as benched,
             j.id as job_id, j."group" as job_group, j.run_id as job_run_id, j.lease_no as job_lease_no,
             j.started_at as job_started_at, j.paid_until as job_paid_until,
             (select count(*) from verify.jobs l where l.node_id = n.id and l.status = 'leased') as leased,
             (select count(*) from verify.jobs d where d.node_id = n.id and d.status = 'done') as done
      from verify.nodes n
      left join lateral (
        select c.id, c."group", c.run_id, c.lease_no, c.started_at, c.paid_until from verify.jobs c
        where c.node_id = n.id and c.status = 'leased' order by c.started_at desc limit 1
      ) j on true
      where ${q.state === 'active' ? ACTIVE_NODE : sql`true`}
      order by (${ACTIVE_NODE}) desc, n.last_seen_at desc nulls last, n.id
      limit ${limit} offset ${offset}`,
    (r: Row) => {
      const endedAt = date(r.ended_at);
      const revokedAt = date(r.revoked_at);
      const expiresAt = date(r.expires_at)!;
      const benched = r.benched === true;
      const state: NodeState = endedAt
        ? 'ended'
        : revokedAt
          ? 'revoked'
          : expiresAt <= now
            ? 'expired'
            : r.job_id
              ? 'busy'
              : benched
                ? 'benched'
                : 'idle';
      return {
        id: r.id as string,
        pool: r.pool as 'compute' | 'fetch',
        state,
        benched,
        resources: { cpus: int(r.cpus), memoryMb: int(r.memory_mb), diskMb: int(r.disk_mb) },
        currentJob: r.job_id
          ? {
              id: r.job_id as string,
              runId: r.job_run_id as string,
              group: r.job_group as string,
              leaseNo: int(r.job_lease_no),
              startedAt: date(r.job_started_at),
              paidUntil: date(r.job_paid_until),
            }
          : null,
        holds: { leasedJobs: int(r.leased), jobsDone: int(r.done) },
        failures: int(r.failures),
        failedAt: date(r.failed_at),
        lastSeenAt: date(r.last_seen_at),
        startedAt: date(r.started_at),
        expiresAt,
        revokedAt,
        endedAt,
        bundle: (r.bundle as string | null) ?? null,
        instanceId: (r.instance_id as string | null) ?? null,
      };
    },
  );
}

// -- runs and jobs ------------------------------------------------------------

export interface JobQuery extends AdminPageQuery {
  /** `open`: queued and leased, in the queue's order. `ended`: what ended in the last days, newest first. */
  state: 'open' | 'ended';
}

/** Why a job last failed on our side: its node went quiet until the lease ran out, or the node said it couldn't. */
export type FailureCause = 'lease_expired' | 'node_failed';

export async function adminJobs(q: JobQuery, database: Executor = getDb(), now = new Date()) {
  const since = new Date(now.getTime() - ALARM_DAYS * 86_400_000);
  const where =
    q.state === 'open'
      ? sql`j.status in ('queued', 'leased')`
      : sql`j.status in ('done', 'stalled', 'cancelled') and coalesce(j.ended_at, r.ended_at) > ${since}`;
  const order = q.state === 'open' ? sql`j.seq` : sql`coalesce(j.ended_at, r.ended_at) desc nulls last, j.seq desc`;
  const page = await paged(
    database,
    q,
    (limit, offset) => sql`
      select j.id, j.run_id, j."group", j.status, j.account_id, a.handle, j.resources, j.failures, j.lease_no,
             j.node_id, j.failed_on, j.retry_at, j.expired, j.paid_until, j.exhausted, j.archive_key,
             (j.charged_free_micro + j.charged_paid_micro)::text as charged_micro,
             j.created_at, j.started_at, j.ended_at,
             r.subject, r.entrypoint, r.status as run_status, r.result as run_result, r.created_at as run_created_at,
             r.ended_at as run_ended_at
      from verify.jobs j
      join verify.runs r on r.id = j.run_id
      left join accounts a on a.id = j.account_id
      where ${where}
      order by ${order}
      limit ${limit} offset ${offset}`,
    (r: Row) => r,
  );
  const subjects = await subjectsOf(database, [...new Set(page.items.map((r) => r.subject as string))]);
  return {
    nextCursor: page.nextCursor,
    items: page.items.map((r) => {
      const failures = int(r.failures);
      const resources = r.resources as { cpus: number; memoryMb: number; diskMb: number };
      return {
        id: r.id as string,
        status: r.status as 'queued' | 'leased' | 'done' | 'stalled' | 'cancelled',
        group: r.group as string,
        account: { id: r.account_id as string, handle: (r.handle as string | null) ?? null },
        subject: subjects.get(r.subject as string)!,
        resources: { cpus: resources.cpus, memoryMb: resources.memoryMb, diskMb: resources.diskMb },
        leaseNo: int(r.lease_no),
        failures,
        lastFailure: failures === 0 ? null : r.expired === true ? 'lease_expired' : ('node_failed' as FailureCause),
        failedOn: (r.failed_on as string[] | null) ?? [],
        nodeId: (r.node_id as string | null) ?? null,
        retryAt: date(r.retry_at),
        paidUntil: date(r.paid_until),
        quotaExhausted: r.exhausted === true,
        archiveKey: (r.archive_key as string | null) ?? null,
        chargedMicro: BigInt(r.charged_micro as string),
        createdAt: date(r.created_at)!,
        startedAt: date(r.started_at),
        endedAt: date(r.ended_at),
        run: {
          id: r.run_id as string,
          entrypoint: r.entrypoint as string,
          status: r.run_status as 'running' | 'done' | 'stalled',
          outcome: outcomeOf(r.run_status as string, r.run_result),
          createdAt: date(r.run_created_at)!,
          endedAt: date(r.run_ended_at),
        },
      };
    }),
  };
}

export type RunOutcome =
  | { kind: 'running' }
  | { kind: 'stalled' }
  | { kind: 'quota_exhausted' }
  | { kind: 'verdict'; verdict: string; reason: string };

function outcomeOf(status: string, result: unknown): RunOutcome {
  const r = result as { outcome?: string; verdict?: string; reason?: string } | null;
  if (r?.outcome === 'ran') return { kind: 'verdict', verdict: r.verdict ?? '', reason: r.reason ?? '' };
  if (r?.outcome === 'quota_exhausted') return { kind: 'quota_exhausted' };
  return status === 'stalled' ? { kind: 'stalled' } : { kind: 'running' };
}

// -- archives -----------------------------------------------------------------

export async function adminArchives(q: AdminPageQuery, database: Executor = getDb()) {
  return paged(
    database,
    q,
    (limit, offset) => sql`
      select a.key, a.bytes::text as bytes, a.complete, jsonb_array_length(a.has) as files, a.used_at, a.made_at,
             u.runs, u.first_at, u.growing
      from verify.archives a
      left join lateral (
        select count(distinct j.run_id) as runs, min(j.started_at) as first_at,
               bool_or(j.status = 'leased') as growing
        from verify.jobs j where j.archive_key = a.key
      ) u on true
      order by a.used_at desc, a.key
      limit ${limit} offset ${offset}`,
    (r: Row) => ({
      key: r.key as string,
      bytes: Number(r.bytes),
      complete: r.complete === true,
      files: int(r.files),
      runs: int(r.runs),
      growing: r.growing === true,
      createdAt: date(r.first_at),
      usedAt: date(r.used_at)!,
      grownAt: date(r.made_at)!,
    }),
  );
}

// -- stored content -----------------------------------------------------------

export interface SnapshotQuery extends AdminPageQuery {
  kind: 'challenge' | 'submission';
}

/** The size of a snapshot, from the fetch that took it. Null when it was taken here, not by a fetch node. */
const SNAPSHOT_BYTES = (t: string) =>
  sql.raw(`(select (f.result->>'bytes')::bigint from verify.fetches f
     where f.repo_url = ${t}.repo_url and f.commit = ${t}.commit and f.status = 'done'
       and f.result->>'bundleSha256' = ${t}.bundle_sha256 limit 1)`);

export async function adminSnapshots(q: SnapshotQuery, database: Executor = getDb()) {
  if (q.kind === 'challenge') {
    const page = await paged(
      database,
      q,
      (limit, offset) => sql`
        select c.id, c.slug, c.title, c.repo_url, c.commit, c.sha256, c.bundle_sha256, c.created_at,
               ${SNAPSHOT_BYTES('c')}::text as bytes
        from challenges c where c.bundle_sha256 is not null
        order by c.created_at desc, c.id desc
        limit ${limit} offset ${offset}`,
      (r: Row) => r,
    );
    const pages = await challengePages(
      database,
      page.items.map((r) => r.id as string),
    );
    return {
      nextCursor: page.nextCursor,
      items: page.items.map((r) => ({
        kind: 'challenge' as const,
        id: r.id as string,
        title: r.title as string,
        url: pages.get(r.id as string) ?? null,
        status: null,
        ...snapshotFields(r),
      })),
    };
  }
  return paged(
    database,
    q,
    (limit, offset) => sql`
      select s.id, s.status, s.repo_url, s.commit, s.sha256, s.bundle_sha256, s.created_at,
             ${SNAPSHOT_BYTES('s')}::text as bytes
      from submissions s where s.bundle_sha256 is not null
      order by s.created_at desc, s.id desc
      limit ${limit} offset ${offset}`,
    (r: Row) => ({
      kind: 'submission' as const,
      id: r.id as string,
      title: null,
      url: pageUrl(submissionPath(r.id as string)),
      status: r.status as string,
      ...snapshotFields(r),
    }),
  );
}

function snapshotFields(r: Row) {
  return {
    repoUrl: r.repo_url as string,
    commit: r.commit as string,
    treeSha256: r.sha256 as string,
    bundleSha256: r.bundle_sha256 as string,
    bytes: intOrNull(r.bytes),
    createdAt: date(r.created_at)!,
  };
}

export async function adminImages(q: AdminPageQuery, database: Executor = getDb()) {
  return paged(
    database,
    q,
    (limit, offset) => sql`
      select i.digest, i.name, i.status, i.failures, i.bad, i.bytes::text as bytes, i.error, i.leased_until,
             i.created_at, i.ended_at
      from verify.images i
      order by i.created_at desc, i.digest
      limit ${limit} offset ${offset}`,
    (r: Row) => ({
      digest: r.digest as string,
      name: r.name as string,
      status: r.status as 'queued' | 'leased' | 'done' | 'failed',
      failures: int(r.failures),
      badCopies: int(r.bad),
      bytes: intOrNull(r.bytes),
      error: (r.error as string | null) ?? null,
      leasedUntil: date(r.leased_until),
      createdAt: date(r.created_at)!,
      endedAt: date(r.ended_at),
    }),
  );
}

// -- the overview -------------------------------------------------------------

/** The outbox events that alarm operators when the web app handles them (`compute/outbox.ts`). */
const ALARM_EVENTS: Record<string, AlarmKind> = {
  'spend.half': 'half_of_cap_spent',
  'image.bad': 'bad_image_copy',
  'node.failing': 'node_failing',
  'queue.stuck': 'queue_stuck',
  'run.stalled': 'retries_exhausted',
};

export async function adminOverview(database: Executor = getDb(), now = new Date()) {
  const since = new Date(now.getTime() - ALARM_DAYS * 86_400_000);
  const sickSince = new Date(now.getTime() - SICK_MS);
  const [counts] = await rows<Row>(
    database,
    sql`select
      (select count(*) from verify.nodes n where ${ACTIVE_NODE}) as nodes_active,
      (select count(*) from verify.nodes n where ${ACTIVE_NODE} and n.pool = 'compute') as nodes_compute,
      (select count(*) from verify.nodes n where ${ACTIVE_NODE} and n.pool = 'fetch') as nodes_fetch,
      (select count(*) from verify.nodes n where ${ACTIVE_NODE}
         and n.failures >= ${SICK_FAILURES} and n.failed_at > ${sickSince}) as nodes_benched,
      (select count(*) from verify.jobs where status = 'queued') as jobs_queued,
      (select count(*) from verify.jobs where status = 'leased') as jobs_leased,
      (select count(*) from verify.jobs where status = 'queued' and failures > 0) as jobs_retrying,
      (select count(*) from verify.runs where status = 'running') as runs_running,
      (select count(*) from verify.runs r where r.status = 'running' and not exists
         (select 1 from verify.jobs j where j.run_id = r.id and j.status in ('queued', 'leased'))) as runs_waiting,
      (select count(*) from verify.runs where status = 'stalled' and ended_at > ${since}) as runs_stalled,
      (select count(*) from verify.runs where status = 'done' and ended_at > ${since}) as runs_done,
      (select count(*) from verify.archives) as archives,
      (select count(*) from verify.archives where complete) as archives_complete,
      (select coalesce(sum(bytes), 0)::text from verify.archives) as archive_bytes,
      (select count(*) from verify.fetches where status = 'queued') as fetches_queued,
      (select count(*) from verify.fetches where status = 'leased') as fetches_leased,
      (select count(*) from verify.fetches where status = 'failed') as fetches_failed,
      (select count(*) from verify.fetches where status = 'done' and for_run) as run_fetches,
      (select coalesce(sum((result->>'bytes')::bigint), 0)::text from verify.fetches
         where status = 'done' and for_run) as run_fetch_bytes,
      (select count(*) from verify.images) as images,
      (select count(*) from verify.images where status = 'done') as images_done,
      (select count(*) from verify.images where status = 'failed') as images_failed,
      (select count(*) from verify.images where status in ('queued', 'leased')) as images_copying,
      (select coalesce(sum(bytes), 0)::text from verify.images) as image_bytes,
      (select count(*) from verify.outbox where processed_at is null) as outbox_open,
      (select min(created_at) from verify.outbox where processed_at is null) as outbox_oldest,
      (select count(*) from verify.outbox where processed_at is null and tries >= ${STUCK_TRIES}) as outbox_stuck`,
  );
  const snapshots = async (table: 'challenges' | 'submissions', kind: 'challenge' | 'submission') => {
    const [r] = await rows<Row>(
      database,
      sql`select count(*) as n, count(distinct t.bundle_sha256) as bundles,
                 coalesce(sum(b.bytes), 0)::text as bytes, count(*) filter (where b.bytes is null) as unknown
          from ${sql.raw(table)} t
          left join lateral (select ${SNAPSHOT_BYTES('t')} as bytes) b on true
          where t.bundle_sha256 is not null`,
    );
    const latest = await adminSnapshots({ kind, limit: 5 }, database);
    return {
      count: int(r.n),
      bundles: int(r.bundles),
      bytes: Number(r.bytes),
      unknownSize: int(r.unknown),
      latest: latest.items,
    };
  };
  const stuck = await rows<Row>(
    database,
    sql`select id::text as id, kind, run_id, tries, created_at from verify.outbox
        where processed_at is null and tries >= ${STUCK_TRIES}
        order by id limit ${OVERVIEW_ITEMS}`,
  );
  const alarmRows = await rows<Row>(
    database,
    sql`select o.id::text as id, o.kind, o.run_id, o.created_at, r.subject from verify.outbox o
        left join verify.runs r on r.id = o.run_id
        where o.kind in (${sql.join(
          Object.keys(ALARM_EVENTS).map((k) => sql`${k}`),
          sql`, `,
        )}) and o.created_at > ${since}
        order by o.created_at desc, o.id desc limit ${OVERVIEW_ITEMS}`,
  );
  const subjects = await subjectsOf(database, [
    ...new Set(alarmRows.flatMap((r) => (r.subject ? [r.subject as string] : []))),
  ]);
  // Markets that started to wait for a `couldnt_finish` to be submitted again (issue #85): each is an alarm.
  const holdAlarms = await rows<Row>(
    database,
    sql`select h.submission_id, h.created_at from market_holds h where h.created_at > ${since}
        order by h.created_at desc, h.market_id limit ${OVERVIEW_ITEMS}`,
  );
  const submissionSubject = (id: string): Subject => ({
    kind: 'submission',
    id,
    url: pageUrl(submissionPath(id)),
  });
  // Those still unresolved, however long ago they started.
  const holdRows = await rows<Row>(
    database,
    sql`select h.market_id, h.submission_id, h.created_at, h.notified_at, m.due_at, p.number, p.slug
        from market_holds h join markets m on m.id = h.market_id join problems p on p.id = m.problem_id
        where m.status = 'open'
        order by h.created_at desc, h.market_id limit ${OVERVIEW_ITEMS}`,
  );
  const windows = await resubmitWindows(
    holdRows.map((r) => r.market_id as string),
    database,
    now,
  );
  const waiting = holdRows.map((r) => ({
    marketId: r.market_id as string,
    url: pageUrl(problemPath({ number: Number(r.number), slug: r.slug as string })),
    dueAt: date(r.due_at)!,
    submission: submissionSubject(r.submission_id as string),
    since: date(r.created_at)!,
    until: windows.get(r.market_id as string)?.until ?? null,
    notifiedAt: date(r.notified_at),
  }));
  const alarms = [
    ...alarmRows.map((r) => ({
      kind: ALARM_EVENTS[r.kind as string],
      event: r.kind as string,
      at: date(r.created_at)!,
      runId: (r.run_id as string | null) ?? null,
      subject: r.subject ? subjects.get(r.subject as string)! : null,
    })),
    // An event that keeps failing alarmed when its tenth try failed; when isn't kept, so it shows as of the event.
    ...stuck
      .filter((r) => date(r.created_at)! > since)
      .map((r) => ({
        kind: 'outbox_stuck' as AlarmKind,
        event: r.kind as string,
        at: date(r.created_at)!,
        runId: (r.run_id as string | null) ?? null,
        subject: null,
      })),
    ...holdAlarms.map((r) => ({
      kind: 'resubmit_hold' as AlarmKind,
      event: 'market.held',
      at: date(r.created_at)!,
      runId: null,
      subject: submissionSubject(r.submission_id as string),
    })),
  ]
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, OVERVIEW_ITEMS);

  const month = monthOf(now);
  const [spend] = await rows<Row>(
    database,
    sql`select spent_micro::text as spent, fetch_micro::text as fetch, alarmed_at from verify.cloud_spend
        where month = ${month}`,
  );

  return {
    at: now,
    nodes: {
      active: int(counts.nodes_active),
      compute: int(counts.nodes_compute),
      fetch: int(counts.nodes_fetch),
      benched: int(counts.nodes_benched),
    },
    queue: {
      jobsQueued: int(counts.jobs_queued),
      jobsLeased: int(counts.jobs_leased),
      jobsRetrying: int(counts.jobs_retrying),
      runsRunning: int(counts.runs_running),
      runsWaiting: int(counts.runs_waiting),
      runsStalled: int(counts.runs_stalled),
      runsDone: int(counts.runs_done),
      sinceDays: ALARM_DAYS,
    },
    archives: {
      count: int(counts.archives),
      complete: int(counts.archives_complete),
      bytes: Number(counts.archive_bytes),
      limitBytes: Number(ARCHIVES_MAX_BYTES),
    },
    storage: {
      challenges: await snapshots('challenges', 'challenge'),
      submissions: await snapshots('submissions', 'submission'),
      runFetches: { count: int(counts.run_fetches), bytes: Number(counts.run_fetch_bytes) },
      fetches: {
        queued: int(counts.fetches_queued),
        leased: int(counts.fetches_leased),
        failed: int(counts.fetches_failed),
      },
      images: {
        count: int(counts.images),
        done: int(counts.images_done),
        copying: int(counts.images_copying),
        failed: int(counts.images_failed),
        bytes: Number(counts.image_bytes),
      },
    },
    health: {
      outbox: {
        open: int(counts.outbox_open),
        oldestOpenAt: date(counts.outbox_oldest),
        stuck: int(counts.outbox_stuck),
        stuckAfterTries: STUCK_TRIES,
        stuckEvents: stuck.map((r) => ({
          id: r.id as string,
          kind: r.kind as string,
          runId: (r.run_id as string | null) ?? null,
          tries: int(r.tries),
          createdAt: date(r.created_at)!,
        })),
      },
      alarms,
      waiting,
      budget: {
        month,
        spentMicro: BigInt((spend?.spent as string | undefined) ?? '0'),
        fetchMicro: BigInt((spend?.fetch as string | undefined) ?? '0'),
        capMicro: PLATFORM_CAP_MICRO,
        fetchCapMicro: FETCH_CAP_MICRO,
        freeQuotaEndsAtMicro: reserveOf(PLATFORM_CAP_MICRO),
        halfAlarmedAt: date(spend?.alarmed_at),
      },
    },
  };
}

export type AdminOverview = Awaited<ReturnType<typeof adminOverview>>;
