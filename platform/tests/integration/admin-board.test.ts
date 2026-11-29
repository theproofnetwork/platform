/**
 * Issue #81: the admin board. `GET /api/v1/admin/backend…` shows admins what
 * the verification backend is doing, read as the web app's role `app`, which
 * may read but never write `verify`, and never sees a node's token.
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool } from '@/db';
import { applyGrants } from '@/db/grants';
import { markets, problems, submissions } from '@/db/schema';
import {
  archives,
  cloudSpend,
  fetches,
  images,
  jobs,
  nodes,
  outbox,
  runs,
  usageEntries,
  wallets,
} from '@/db/verify-schema';
import { adminArchives, adminImages, adminJobs, adminNodes, adminOverview, adminSnapshots } from '@/server/admin-board';
import { STUCK_TRIES } from '@/server/compute/outbox';
import { lease, monthOf, startRun } from '@/server/compute/queue';
import type { Executor } from '@/server/ledger';
import { createSubmission } from '@/server/submissions';
import { settleDue } from '@/server/verification/outcome';
import { SEED_ACCOUNTS, upsertSeedAccount } from '../../scripts/seed-accounts';
import { decide, standIn } from '../../scripts/stand-in';
import { api, authCall, cookieFrom, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

/** What a node's token hash is in this test: it must never be seen. */
const TOKEN_HASH = 'f00dfeed'.repeat(8);
const SMALL = { cpus: 1, memoryMb: 1024, diskMb: 1024 };
const HOUR = 3_600_000;

beforeEach(async () => {
  await resetDatabase();
});

afterAll(async () => {
  await closePool();
});

const payload = { manifest: standIn, params: {}, inputs: {}, resources: {} };

/** A backend with something in every section. */
async function seedBackend() {
  const now = new Date();
  const alice = await makeTrader('alice');
  const market = await makeMarket(alice.id, 'collatz', 'Collatz');
  const [{ number: problemNumber }] = await db
    .select({ number: problems.number })
    .from(problems)
    .where(eq(problems.id, market.problemId));

  const far = new Date(now.getTime() + 12 * HOUR);
  await db.insert(nodes).values([
    { id: 'compute-1', tokenSha256: TOKEN_HASH, pool: 'compute', expiresAt: far, ...SMALL, startedAt: now },
    { id: 'fetch-1', tokenSha256: 'b'.repeat(64), pool: 'fetch', expiresAt: far, ...SMALL, lastSeenAt: now },
    { id: 'sick-1', tokenSha256: 'c'.repeat(64), expiresAt: far, ...SMALL, failures: 3, failedAt: now },
    { id: 'gone-1', tokenSha256: 'd'.repeat(64), expiresAt: far, ...SMALL, endedAt: now },
  ]);

  // A submission with its snapshot, taken by a fetch node.
  const [submission] = await db
    .insert(submissions)
    .values({
      challengeId: market.challenge.id,
      verifierId: market.verifier.id,
      accountId: alice.id,
      repoUrl: 'https://github.com/alice/proofs',
      commit: 'e'.repeat(40),
      sha256: '5'.repeat(64),
      bundleSha256: '6'.repeat(64),
      params: { module: 'Proofs' },
      status: 'verifying',
    })
    .returning();
  await db.insert(fetches).values([
    {
      repoUrl: 'https://github.com/alice/proofs',
      commit: 'e'.repeat(40),
      keepFile: '',
      status: 'done',
      result: { sha256: '5'.repeat(64), bundleSha256: '6'.repeat(64), bytes: 1234, keptFile: null },
      createdAt: now,
      endedAt: now,
    },
    { repoUrl: 'https://github.com/x/dep', commit: 'f'.repeat(40), keepFile: '', status: 'queued', createdAt: now },
  ]);

  // Funds, then a job leased by compute-1 that adds to an archive.
  await db.insert(wallets).values({ accountId: alice.id, freeMicro: 1_000_000n, freeAt: now });
  await db
    .insert(usageEntries)
    .values({ accountId: alice.id, kind: 'refill', freeMicro: 1_000_000n, paidMicro: 0n, createdAt: now });
  const leasedRun = await startRun(
    db,
    { accountId: alice.id, subject: `submission:${submission.id}`, entrypoint: 'verify', payload },
    now,
  );
  await db.update(jobs).set({ archiveKey: 'archive-key-1' }).where(eq(jobs.runId, leasedRun.id));
  await db.insert(archives).values({
    key: 'archive-key-1',
    sha256: '7'.repeat(64),
    bytes: 5_000_000_000n,
    has: ['a', 'b'],
    usedAt: now,
    madeAt: now,
  });
  const leased = await lease(db, 'compute-1', { now });
  expect(leased?.job.runId).toBe(leasedRun.id);

  // The check of the challenge, queued again after its node went quiet.
  const checkRun = await startRun(
    db,
    {
      accountId: alice.id,
      subject: `challenge:${market.challenge.id}:${market.verifier.id}:1`,
      entrypoint: 'verify',
      payload,
    },
    new Date(now.getTime() + 1),
  );
  await db
    .update(jobs)
    .set({ failures: 1, expired: true, failedOn: ['sick-1'] })
    .where(eq(jobs.runId, checkRun.id));

  // One that ended, with a verdict.
  const doneRun = await startRun(
    db,
    { accountId: alice.id, subject: `submission:${randomUUID()}`, entrypoint: 'verify', payload },
    now,
  );
  await db
    .update(runs)
    .set({ status: 'done', result: { outcome: 'ran', verdict: 'passed', reason: 'ok', message: '' }, endedAt: now })
    .where(eq(runs.id, doneRun.id));
  await db.update(jobs).set({ status: 'done', endedAt: now }).where(eq(jobs.runId, doneRun.id));

  await db.insert(images).values([
    { digest: '8'.repeat(64), name: 'ghcr.io/x/ok@sha256:8', status: 'done', bytes: 2_000_000n, createdAt: now },
    { digest: '9'.repeat(64), name: 'ghcr.io/x/bad@sha256:9', status: 'failed', error: 'not found', createdAt: now },
  ]);
  await db.insert(outbox).values([
    { kind: 'run.stalled', runId: checkRun.id, createdAt: now, processedAt: now },
    { kind: 'spend.half', createdAt: new Date(now.getTime() - HOUR), processedAt: now },
    // Older than the board looks back.
    { kind: 'queue.stuck', createdAt: new Date(now.getTime() - 8 * 24 * HOUR), processedAt: now },
    { kind: 'run.done', runId: doneRun.id, createdAt: now, tries: STUCK_TRIES },
  ]);
  await db
    .insert(cloudSpend)
    .values({ month: monthOf(now), spentMicro: 12_345_678n, fetchMicro: 2_000_000n, alarmedAt: now });

  return { alice, market, submission, problemNumber, leasedRun, checkRun, doneRun, leasedJob: leased!.job };
}

async function admin() {
  return (await personWithToken('root', ['read', 'trade', 'admin'])).token;
}

const ENDPOINTS = [
  '/admin/backend',
  '/admin/backend/nodes',
  '/admin/backend/jobs',
  '/admin/backend/archives',
  '/admin/backend/snapshots',
  '/admin/backend/images',
];

describe('who may read the admin board (issue #81)', () => {
  it.each(ENDPOINTS)('I81: %s is 401 without credentials', async (path) => {
    const res = await api('GET', path);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it.each(ENDPOINTS)('I81: %s is 403 for a trader', async (path) => {
    const { token } = await personWithToken('trader');
    const res = await api('GET', path, { token });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it.each(ENDPOINTS)('I81: %s answers an admin', async (path) => {
    const res = await api('GET', path, { token: await admin() });
    expect(res.status).toBe(200);
  });

  it('I81: a signed-in admin may read it, a signed-in trader may not', async () => {
    const sessionOf = async (who: 'dev' | 'admin') => {
      await upsertSeedAccount(who, 'seed-password-long', db);
      const res = await authCall('POST', '/sign-in/email', {
        body: { email: SEED_ACCOUNTS[who].email, password: 'seed-password-long' },
      });
      return cookieFrom(res);
    };
    const saved = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = SEED_ACCOUNTS.admin.email;
    try {
      expect((await api('GET', '/admin/backend', { cookie: await sessionOf('admin') })).status).toBe(200);
      expect((await api('GET', '/admin/backend', { cookie: await sessionOf('dev') })).status).toBe(403);
    } finally {
      process.env.ADMIN_EMAILS = saved;
    }
  });

  it('I81: the board is in the OpenAPI document, admin scope only', async () => {
    const doc = (await api('GET', '/openapi.json')).body;
    for (const path of ENDPOINTS) {
      const op = doc.paths[path]?.get;
      expect(op, path).toBeTruthy();
      expect(op.security).toEqual([{ bearer: ['admin'] }, { session: [] }]);
      expect(op.responses['200']).toBeTruthy();
    }
  });
});

describe('what the admin board shows (issue #81)', () => {
  it('I81: the overview counts nodes, jobs, archives, storage and health', async () => {
    const s = await seedBackend();
    const res = await api('GET', '/admin/backend', { token: await admin() });
    expect(res.status).toBe(200);
    const o = res.body;
    expect(o.nodes).toEqual({ active: 3, compute: 2, fetch: 1, benched: 1 });
    expect(o.queue).toMatchObject({ jobsQueued: 1, jobsLeased: 1, jobsRetrying: 1, runsRunning: 2, runsDone: 1 });
    expect(o.archives).toEqual({ count: 1, complete: 1, bytes: 5_000_000_000, limitBytes: 100_000_000_000 });
    expect(o.storage.submissions).toMatchObject({ count: 1, bundles: 1, bytes: 1234, unknownSize: 0 });
    expect(o.storage.submissions.latest[0]).toMatchObject({
      id: s.submission.id,
      commit: 'e'.repeat(40),
      url: `http://test.local/submissions/${s.submission.id}`,
      bytes: 1234,
    });
    // Challenges taken without a fetch node have no known size.
    expect(o.storage.challenges).toMatchObject({ count: 1, bytes: 0, unknownSize: 1 });
    expect(o.storage.challenges.latest[0]).toMatchObject({
      id: s.market.challenge.id,
      title: 'Collatz',
      url: `http://test.local/problems/${s.problemNumber}`,
    });
    expect(o.storage.fetches).toEqual({ queued: 1, leased: 0, failed: 0 });
    // makeVerifier's stand-in image, and the two above.
    expect(o.storage.images).toMatchObject({ count: 3, done: 2, failed: 1, bytes: 2_000_000 });
    expect(o.health.outbox).toMatchObject({ open: 1, stuck: 1, stuckAfterTries: STUCK_TRIES });
    expect(o.health.outbox.stuckEvents).toEqual([
      expect.objectContaining({ kind: 'run.done', runId: s.doneRun.id, tries: STUCK_TRIES }),
    ]);
    expect(o.health.alarms.map((a: { kind: string }) => a.kind).sort()).toEqual([
      'half_of_cap_spent',
      'outbox_stuck',
      'retries_exhausted',
    ]);
    const stalled = o.health.alarms.find((a: { kind: string }) => a.kind === 'retries_exhausted');
    expect(stalled.subject).toEqual({
      kind: 'challenge',
      id: s.market.challenge.id,
      url: `http://test.local/problems/${s.problemNumber}`,
    });
    expect(o.health.budget).toMatchObject({
      spentMicro: '12345678',
      fetchMicro: '2000000',
      capMicro: '80000000',
      fetchCapMicro: '15000000',
      freeQuotaEndsAtMicro: '64000000',
    });
    expect(o.health.budget.halfAlarmedAt).not.toBeNull();
  });

  it('issue #85 lists the markets waiting for a resubmission, each with its alarm', async () => {
    const alice = await makeTrader('alice');
    const market = await makeMarket(alice.id, 'collatz', 'Collatz');
    const locator = {
      git: { repoUrl: 'https://github.com/alice/proofs', commit: 'c'.repeat(40) },
      params: { module: 'Proofs' },
    };
    const { submission } = await createSubmission({ marketId: market.marketId, accountId: alice.id, locator }, db);
    await decide(db, submission.id, { verdict: 'couldnt_finish', reason: 'timeout' });
    await db.update(markets).set({ dueAt: new Date() }).where(eq(markets.id, market.marketId));
    expect(await settleDue(null, db)).toEqual([]);
    const [{ number }] = await db
      .select({ number: problems.number })
      .from(problems)
      .where(eq(problems.id, market.problemId));

    const o = (await api('GET', '/admin/backend', { token: await admin() })).body;
    const sub = { kind: 'submission', id: submission.id, url: `http://test.local/submissions/${submission.id}` };
    const [{ decidedAt }] = await db.select().from(submissions).where(eq(submissions.id, submission.id));
    expect(o.health.waiting).toEqual([
      {
        marketId: market.marketId,
        url: `http://test.local/problems/${number}`,
        dueAt: expect.any(String),
        submission: sub,
        since: expect.any(String),
        until: new Date(decidedAt!.getTime() + 2 * 86_400_000).toISOString(),
        // Nothing has mailed it yet: the cron's settling pass, with the operators' alarms, does.
        notifiedAt: null,
      },
    ]);
    expect(o.health.alarms).toContainEqual({
      kind: 'resubmit_hold',
      event: 'market.held',
      at: expect.any(String),
      runId: null,
      subject: sub,
    });
  });

  it('I81: nodes show their pool, state, current job, last contact and what they hold', async () => {
    const s = await seedBackend();
    const token = await admin();
    const active = (await api('GET', '/admin/backend/nodes', { token })).body.items;
    expect(active.map((n: { id: string }) => n.id).sort()).toEqual(['compute-1', 'fetch-1', 'sick-1']);
    const compute = active.find((n: { id: string }) => n.id === 'compute-1');
    expect(compute).toMatchObject({
      pool: 'compute',
      state: 'busy',
      benched: false,
      currentJob: { id: s.leasedJob.id, runId: s.leasedRun.id, group: 'check', leaseNo: 1 },
      holds: { leasedJobs: 1, jobsDone: 0 },
    });
    expect(compute.startedAt).not.toBeNull();
    expect(active.find((n: { id: string }) => n.id === 'sick-1')).toMatchObject({ state: 'benched', benched: true });
    expect(active.find((n: { id: string }) => n.id === 'fetch-1')).toMatchObject({ pool: 'fetch', state: 'idle' });
    const all = (await api('GET', '/admin/backend/nodes?state=all', { token })).body.items;
    expect(all.find((n: { id: string }) => n.id === 'gone-1')).toMatchObject({ state: 'ended' });
  });

  it('I81: jobs show status, group, age, account, link, lease, attempts and why they failed', async () => {
    const s = await seedBackend();
    const token = await admin();
    const open = (await api('GET', '/admin/backend/jobs', { token })).body.items;
    expect(open).toHaveLength(2);
    // The queue's order.
    expect(open[0]).toMatchObject({
      status: 'leased',
      group: 'check',
      account: { id: s.alice.id, handle: 'alice' },
      subject: { kind: 'submission', id: s.submission.id, url: `http://test.local/submissions/${s.submission.id}` },
      leaseNo: 1,
      failures: 0,
      lastFailure: null,
      nodeId: 'compute-1',
      archiveKey: 'archive-key-1',
      run: { id: s.leasedRun.id, status: 'running', outcome: { kind: 'running' } },
    });
    expect(BigInt(open[0].chargedMicro)).toBeGreaterThan(0n);
    expect(open[1]).toMatchObject({
      status: 'queued',
      subject: { kind: 'challenge', id: s.market.challenge.id },
      failures: 1,
      lastFailure: 'lease_expired',
      failedOn: ['sick-1'],
    });
    const ended = (await api('GET', '/admin/backend/jobs?state=ended', { token })).body.items;
    expect(ended).toEqual([
      expect.objectContaining({
        status: 'done',
        run: expect.objectContaining({
          id: s.doneRun.id,
          outcome: { kind: 'verdict', verdict: 'passed', reason: 'ok' },
        }),
      }),
    ]);
  });

  it('I81: archives show key, size, times and how many runs read them', async () => {
    await seedBackend();
    const items = (await api('GET', '/admin/backend/archives', { token: await admin() })).body.items;
    expect(items).toEqual([
      expect.objectContaining({ key: 'archive-key-1', bytes: 5_000_000_000, files: 2, runs: 1, growing: true }),
    ]);
    expect(items[0].createdAt).not.toBeNull();
    expect(items[0].usedAt).not.toBeNull();
    expect(items[0].grownAt).not.toBeNull();
  });

  it('I81: snapshots of each kind, and image copies with their state', async () => {
    const s = await seedBackend();
    const token = await admin();
    const subs = (await api('GET', '/admin/backend/snapshots', { token })).body.items;
    expect(subs).toEqual([expect.objectContaining({ kind: 'submission', id: s.submission.id, status: 'verifying' })]);
    const chals = (await api('GET', '/admin/backend/snapshots?kind=challenge', { token })).body.items;
    expect(chals).toEqual([expect.objectContaining({ kind: 'challenge', id: s.market.challenge.id, bytes: null })]);
    const imgs = (await api('GET', '/admin/backend/images', { token })).body.items;
    expect(imgs.find((i: { status: string }) => i.status === 'failed')).toMatchObject({ error: 'not found' });
  });
});

describe('paging and limits of the admin board (issue #81)', () => {
  it('I81: every list pages to its end with nextCursor, without repeats', async () => {
    await seedBackend();
    const token = await admin();
    for (const [path, expected] of [
      ['/admin/backend/nodes?state=all', 4],
      ['/admin/backend/jobs', 2],
      ['/admin/backend/images', 3],
    ] as const) {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const url = `${path}${path.includes('?') ? '&' : '?'}limit=1${cursor ? `&cursor=${cursor}` : ''}`;
        const res = await api('GET', url, { token });
        expect(res.status).toBe(200);
        expect(res.body.items.length).toBeLessThanOrEqual(1);
        seen.push(...res.body.items.map((i: { id?: string; digest?: string }) => i.id ?? i.digest));
        cursor = res.body.nextCursor;
        pages++;
      } while (cursor && pages < 10);
      expect(new Set(seen).size, path).toBe(expected);
      expect(seen.length, path).toBe(expected);
    }
  });

  it.each([
    '/admin/backend/nodes?limit=0',
    '/admin/backend/nodes?limit=201',
    '/admin/backend/jobs?limit=x',
    '/admin/backend/jobs?state=everything',
    '/admin/backend/nodes?state=dead',
    '/admin/backend/snapshots?kind=verifier',
    `/admin/backend/archives?cursor=${'x'.repeat(600)}`,
  ])('I81: refuses %s', async (path) => {
    const res = await api('GET', path, { token: await admin() });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
  });

  it('I81: a cursor it didn’t make starts at the top', async () => {
    await seedBackend();
    const res = await api('GET', '/admin/backend/nodes?state=all&cursor=bm9wZQ', { token: await admin() });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(4);
  });
});

describe('no secrets on the admin board (issue #81)', () => {
  it('I81: no endpoint shows a node’s token or its hash', async () => {
    await seedBackend();
    const token = await admin();
    for (const path of [...ENDPOINTS, '/admin/backend/nodes?state=all', '/admin/backend/snapshots?kind=challenge']) {
      const res = await api('GET', path, { token });
      const text = JSON.stringify(res.body);
      expect(text, path).not.toContain(TOKEN_HASH);
      expect(text, path).not.toMatch(/token/i);
    }
  });

  it('I81: no admin schema in the OpenAPI document has a field for a token', async () => {
    const doc = (await api('GET', '/openapi.json')).body;
    const schemas = Object.entries(doc.components.schemas).filter(([name]) => name.startsWith('Admin'));
    expect(schemas.length).toBeGreaterThan(5);
    for (const [name, schema] of schemas) expect(JSON.stringify(schema), name).not.toMatch(/token/i);
  });
});

describe('the app role and the admin board (issue #81)', () => {
  const as = async (role: string, statement: string) => {
    const client = await getPool().connect();
    try {
      await client.query('begin');
      await client.query(`set local role ${role}`);
      await client.query(statement);
      return 'allowed';
    } catch (err) {
      if ((err as { code?: string }).code === '42501') return 'denied';
      throw err;
    } finally {
      await client.query('rollback');
      client.release();
    }
  };

  beforeEach(async () => {
    for (const role of ['app', 'verify']) {
      await db.execute(
        sql.raw(`do $$ begin create role ${role} nologin; exception when duplicate_object then null; end $$`),
      );
    }
    await applyGrants(getPool());
  });

  it('I81: reads every section as the app role', async () => {
    await seedBackend();
    const read = await db.transaction(async (tx) => {
      await tx.execute(sql.raw('set local role app'));
      const database = tx as Executor;
      return {
        overview: await adminOverview(database),
        nodes: await adminNodes({ state: 'all', limit: 50 }, database),
        open: await adminJobs({ state: 'open', limit: 50 }, database),
        ended: await adminJobs({ state: 'ended', limit: 50 }, database),
        archives: await adminArchives({ limit: 50 }, database),
        challenges: await adminSnapshots({ kind: 'challenge', limit: 50 }, database),
        submissions: await adminSnapshots({ kind: 'submission', limit: 50 }, database),
        images: await adminImages({ limit: 50 }, database),
      };
    });
    expect(read.overview.nodes.active).toBe(3);
    expect(read.nodes.items).toHaveLength(4);
    expect(read.open.items).toHaveLength(2);
    expect(read.ended.items).toHaveLength(1);
    expect(read.archives.items).toHaveLength(1);
    expect(read.challenges.items).toHaveLength(1);
    expect(read.submissions.items).toHaveLength(1);
    expect(read.images.items).toHaveLength(3);
  });

  it.each([
    'select token_sha256 from verify.nodes',
    'select * from verify.nodes',
    'update verify.nodes set failures = 0',
    "insert into verify.nodes (id, token_sha256, cpus, memory_mb, disk_mb, expires_at) values ('x', 'x', 1, 1, 1, now())",
    'delete from verify.nodes',
    "insert into verify.archives (key, sha256, bytes, has, used_at) values ('k', 's', 1, '[]', now())",
    'update verify.archives set bytes = 0',
    'delete from verify.archives',
    'update verify.cloud_spend set spent_micro = 0',
    'update verify.runs set status = null',
    'delete from verify.outbox',
    'select 1 from verify.results',
    'select 1 from verify.stale_objects',
  ])('I81: app may not: %s', async (statement) => {
    expect(await as('app', statement)).toBe('denied');
  });

  it.each([
    'select id, pool, last_seen_at, failures from verify.nodes',
    'select key, bytes, used_at from verify.archives',
  ])('I81: app may: %s', async (statement) => {
    expect(await as('app', statement)).toBe('allowed');
  });
});
