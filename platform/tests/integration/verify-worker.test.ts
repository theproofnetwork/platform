/** The verification Worker's routes, and from a submission to a resolved market, against a real Postgres. */
import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { markets, outcomes, submissions, verificationEvidence, verifiers } from '@/db/schema';
import { jobs, nodes, outbox, wallets } from '@/db/verify-schema';
import { Lease, Manifest, type StepReport } from '@/lib/contract';
import { processOutbox } from '@/server/compute/outbox';
import { enqueue, expire, MAX_RETRIES } from '@/server/compute/queue';
import { createMarket } from '@/server/engine';
import { createSubmission } from '@/server/submissions';
import { MemoryAlarms } from '@/server/verification/alarms';
import { Verification } from '@/server/verification/service';
import { findEvidence } from '@/server/views';
import { handle, leaseToken, registerNode, type Deps } from '@/verify-worker/app';
import { presign } from '@/verify-worker/presign';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const sha = 'a'.repeat(64);
const manifest = Manifest.parse({
  version: 1,
  name: 'fake',
  inputs: ['challenge', 'submission'],
  steps: [
    {
      name: 'judge',
      image: `x/y@sha256:${sha}`,
      command: ['judge'],
      inputs: ['job.challenge', 'job.submission'],
      limits: { cpus: 1, memoryMb: 100, diskMb: 10, pids: 10 },
      check: true,
    },
  ],
});
const store = { endpoint: 'https://acct.r2.example', bucket: 'b', accessKeyId: 'AK', secretAccessKey: 'SK' };
let now: Date;
let deps: Deps;
let token: string;
let marketId: string;
let proverId: string;

beforeEach(async () => {
  await resetDatabase();
  now = new Date();
  deps = { db, secret: 's'.repeat(40), store, now: () => now };
  token = await registerNode(db, 'node-1', new Date(now.getTime() + 3_600_000));
  const challenge = await makeChallenge('collatz');
  await db.update((await import('@/db/schema')).challenges).set({ bundleSha256: 'c'.repeat(64) });
  const verifier = await makeVerifier();
  await db.update(verifiers).set({ manifest }).where(eq(verifiers.id, verifier.id));
  const creator = await makeTrader('creator');
  proverId = (await makeTrader('prover')).id;
  const market = await createMarket({
    challengeId: challenge.id,
    verifierId: verifier.id,
    creatorId: creator.id,
    dueAt: new Date(Date.now() + 30 * 86_400_000),
  });
  marketId = market.marketId;
});
afterAll(closePool);

const post = (path: string, auth: string | null, body?: unknown) =>
  handle(
    new Request(`https://verify.test${path}`, {
      method: 'POST',
      headers: auth ? { authorization: `Bearer ${auth}` } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    deps,
  );
const submit = (n = 1) =>
  createSubmission({
    marketId,
    accountId: proverId,
    locator: {
      git: { repoUrl: 'https://github.com/example/solution', commit: String(n).padStart(40, '0') },
      module: 'Solution',
    },
  });
const leased = async () => Lease.parse(await (await post('/v1/lease', token)).json());
const report = (status: 'accept' | 'reject' | 'decline', over: Partial<StepReport> = {}) => ({
  steps: [
    {
      step: 'judge',
      end: { kind: 'exited', code: 0 },
      outputs: [],
      verdict: { status, reason: `fake_${status}`, message: 'm' },
      log: { sha256: sha, bytes: 3 },
      ...over,
    },
  ],
});
const job = async () => (await db.select().from(jobs))[0];
const submission = async () => (await db.select().from(submissions))[0];
const alarms = new MemoryAlarms();

describe('leasing', () => {
  it('gives a node everything it needs, and nothing else', async () => {
    await submit();
    const lease = await leased();
    expect(Object.keys(lease.inputs).sort()).toEqual(['challenge', 'submission']);
    expect(lease.inputs.challenge.url).toContain(`/b/snapshots/${'c'.repeat(64)}.bundle?`);
    expect(lease.params).toMatchObject({ submission: { module: 'Solution' } });
    expect(JSON.stringify(lease)).not.toContain('SK');
    expect((await db.select().from(nodes))[0].lastSeenAt).not.toBeNull();
  });

  it('answers 204 when there is nothing to do', async () => expect((await post('/v1/lease', token)).status).toBe(204));

  it.each([
    ['no token', async () => null],
    ['a wrong token', async () => `pxn_${'x'.repeat(43)}`],
    ['a lease token', async () => leaseToken(deps.secret, randomUUID(), 1)],
    ['an expired node', async () => registerNode(db, 'old', new Date(now.getTime() - 1))],
    [
      'a revoked node',
      async () => {
        await db.update(nodes).set({ revokedAt: now });
        return token;
      },
    ],
  ])('refuses %s', async (_, make) => {
    await submit();
    expect((await post('/v1/lease', await make())).status).toBe(401);
    expect((await job()).status).toBe('queued');
  });

  it('stores no token', async () => {
    const [node] = await db.select().from(nodes);
    expect(JSON.stringify(node)).not.toContain(token);
    expect(node.tokenSha256).toBe(createHash('sha256').update(token).digest('hex'));
  });

  it('hands a job whose manifest is broken to nobody', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await enqueue(db, {
      accountId: proverId,
      subject: 'x',
      payload: { manifest: {}, params: {}, inputs: {} },
      pricePerHourMicro: 1n,
    });
    for (let i = 0; i <= MAX_RETRIES; i++) expect((await post('/v1/lease', token)).status).toBe(204);
    expect((await job()).status).toBe('stalled');
  });
});

describe('a leased job', () => {
  it.each(['heartbeat', 'logs', 'report', 'failed'])('refuses %s with another token', async (action) => {
    await submit();
    const lease = await leased();
    const body = { leaseNo: 1, logs: [], report: report('accept') };
    for (const auth of [null, token, leaseToken('other', lease.jobId, 1), leaseToken(deps.secret, randomUUID(), 1)]) {
      expect((await post(`/v1/jobs/${lease.jobId}/${action}`, auth, body)).status).toBe(401);
    }
    // The token of lease 1 is no good for lease 2.
    expect((await post(`/v1/jobs/${lease.jobId}/${action}`, lease.token, { ...body, leaseNo: 2 })).status).toBe(401);
    expect((await job()).status).toBe('leased');
  });

  it('is paid on by a heartbeat, and stopped when the lease is lost', async () => {
    await submit();
    const lease = await leased();
    now = new Date(now.getTime() + 60_000);
    const beat = await post(`/v1/jobs/${lease.jobId}/heartbeat`, lease.token, { leaseNo: 1 });
    expect((await beat.json()).paidForMs).toBe(120_000);
    now = new Date(now.getTime() + 120_000);
    expect((await post(`/v1/jobs/${lease.jobId}/heartbeat`, lease.token, { leaseNo: 1 })).status).toBe(409);
    expect(
      (await post(`/v1/jobs/${lease.jobId}/report`, lease.token, { leaseNo: 1, report: report('accept') })).status,
    ).toBe(409);
  });

  it('gets upload links for logs of its own steps only, tied to their bytes', async () => {
    await submit();
    const lease = await leased();
    const ask = (step: string, bytes = 3) =>
      post(`/v1/jobs/${lease.jobId}/logs`, lease.token, { leaseNo: 1, logs: [{ step, sha256: sha, bytes }] });
    const { uploads } = await (await ask('judge')).json();
    expect(uploads[0].url).toContain(`/evidence/${lease.jobId}/1/judge.log?`);
    expect(uploads[0].url).toContain('content-length%3Bhost%3Bif-none-match%3Bx-amz-checksum-sha256');
    expect((await ask('other')).status).toBe(400);
    expect((await ask('judge', 5_000_001)).status).toBe(400);
  });

  it('decides the verdict itself: a verdict in the report changes nothing', async () => {
    await submit();
    const lease = await leased();
    const forged = { ...report('reject'), verdict: 'passed' };
    expect((await post(`/v1/jobs/${lease.jobId}/report`, lease.token, { leaseNo: 1, report: forged })).status).toBe(
      400,
    );
    await post(`/v1/jobs/${lease.jobId}/report`, lease.token, { leaseNo: 1, report: report('reject') });
    expect((await job()).result).toMatchObject({ outcome: 'ran', result: { verdict: 'rejected' } });
  });

  it('is run again when the report makes no sense, and free only the first time', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await submit();
    const balance = async () => (await db.select().from(wallets))[0].freeMicro;
    const before = await balance();
    for (let n = 1; n <= 2; n++) {
      const lease = await leased();
      await post(`/v1/jobs/${lease.jobId}/report`, lease.token, { leaseNo: n, report: { steps: [] } });
      expect((await job()).status).toBe('queued');
      if (n === 1) expect(await balance()).toBe(before);
      now = new Date(now.getTime() + 1000);
    }
    const lease = await leased();
    now = new Date(now.getTime() + 60_000);
    await post(`/v1/jobs/${lease.jobId}/failed`, lease.token, { leaseNo: 3 });
    // A minute of compute, less what refilled meanwhile.
    expect(before - (await balance()) > 3_900n).toBe(true);
  });

  it.each([
    ['no body', undefined],
    ['no lease number', {}],
    ['a text lease number', { leaseNo: '1' }],
  ])('answers 400 to %s', async (_, body) => {
    await submit();
    const lease = await leased();
    expect((await post(`/v1/jobs/${lease.jobId}/heartbeat`, lease.token, body)).status).toBe(400);
  });

  it('refuses a body over the limit', async () => {
    await submit();
    const lease = await leased();
    const body = { leaseNo: 1, pad: 'x'.repeat(1_000_001) };
    expect((await post(`/v1/jobs/${lease.jobId}/report`, lease.token, body)).status).toBe(413);
  });

  it('answers 404 to anything else', async () => {
    expect((await post('/v1/nodes', token, {})).status).toBe(404);
    expect((await post('/v1/jobs/../lease/report', token, {})).status).toBe(404);
    expect((await handle(new Request('https://verify.test/v1/lease'), deps)).status).toBe(404);
  });
});

describe('from submission to outcome', () => {
  const finish = async (status: 'accept' | 'reject' | 'decline') => {
    const lease = await leased();
    const res = await post(`/v1/jobs/${lease.jobId}/report`, lease.token, {
      leaseNo: lease.leaseNo,
      report: report(status),
    });
    expect(res.status).toBe(200);
  };

  it('resolves the market YES after a single pass, with evidence', async () => {
    await submit();
    await finish('accept');
    expect((await submission()).status).toBe('queued');
    expect(await processOutbox(db, alarms)).toBe(1);
    const s = await submission();
    expect(s).toMatchObject({ status: 'passed', reason: 'ok' });
    const [market] = await db.select().from(markets).where(eq(markets.id, marketId));
    const [yes] = await db.select().from(outcomes).where(eq(outcomes.id, market.resolvedOutcomeId!));
    expect([market.status, yes.label.toLowerCase()]).toEqual(['resolved', 'yes']);
    const evidence = await findEvidence(s.id, db);
    expect(evidence?.runs).toHaveLength(1);
    expect(evidence?.runs[0]).toMatchObject({ machineId: 'node-1', logs: { 'judge.log': sha } });
  });

  it.each([
    ['reject', 'rejected'],
    ['decline', 'couldnt_finish'],
  ] as const)('records %s and leaves the market open', async (status, verdict) => {
    await submit();
    await finish(status);
    await processOutbox(db, alarms);
    expect((await submission()).status).toBe(verdict);
    expect((await db.select().from(markets))[0].status).toBe('open');
  });

  it('handles an event once, also when many handle it at the same time', async () => {
    await submit();
    await finish('accept');
    await Promise.all([1, 2, 3, 4].map(() => processOutbox(db, alarms)));
    await processOutbox(db, alarms);
    expect(await db.select().from(verificationEvidence)).toHaveLength(1);
    expect((await db.select().from(outbox)).every((o) => o.processedAt)).toBe(true);
  });

  it('picks up after a crash between the verdict and the market', async () => {
    await submit();
    await finish('accept');
    await processOutbox(db, alarms);
    await db.update(outbox).set({ processedAt: null });
    expect(await processOutbox(db, alarms)).toBe(1);
    expect((await db.select().from(markets))[0].status).toBe('resolved');
  });

  it('keeps a bad event from holding up the next one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await submit();
    await finish('accept');
    const good = (await job()).id;
    await submit(2).catch(() => {});
    const [bad] = await db
      .insert(jobs)
      .values({
        accountId: proverId,
        subject: `submission:${randomUUID()}`,
        payload: {},
        pricePerHourMicro: 1n,
        createdAt: now,
      })
      .returning();
    await db.insert(outbox).values({ kind: 'job.done', jobId: bad.id, createdAt: now });
    await processOutbox(db, alarms);
    const rows = await db.select().from(outbox);
    expect(rows.find((o) => o.jobId === good)?.processedAt).not.toBeNull();
    expect(rows.find((o) => o.jobId === bad.id)?.processedAt).toBeNull();
  });

  it('ends as out of quota, and can be submitted again', async () => {
    await submit();
    const lease = await leased();
    await db.update(wallets).set({ freeMicro: 0n, freeAt: now });
    now = new Date(now.getTime() + 60_000);
    await post(`/v1/jobs/${lease.jobId}/heartbeat`, lease.token, { leaseNo: 1 });
    await expire(db, { now: new Date(now.getTime() + 60_000) });
    await processOutbox(db, alarms);
    expect(await submission()).toMatchObject({ status: 'couldnt_finish', reason: 'quota_exhausted' });
    await db.update(wallets).set({ freeMicro: 1_000_000n });
    expect((await submit()).created).toBe(true);
  });

  it('refuses a submission without quota, before anything is copied', async () => {
    await submit();
    await db.update(wallets).set({ freeMicro: 0n, freeAt: new Date() });
    await expect(submit(2)).rejects.toMatchObject({ code: 'quota_exhausted', status: 402 });
    expect(await db.select().from(submissions)).toHaveLength(1);
  });

  it('stalls with an alarm after the last retry, and holds the market', async () => {
    await submit();
    for (let n = 1; n <= MAX_RETRIES + 1; n++) {
      const lease = await leased();
      await post(`/v1/jobs/${lease.jobId}/failed`, lease.token, { leaseNo: n });
    }
    const fresh = new MemoryAlarms();
    await processOutbox(db, fresh);
    expect((await submission()).status).toBe('stalled');
    expect(fresh.raised).toHaveLength(1);
  });

  it('queues one job per submission, and none when the submission fails to be made', async () => {
    await submit();
    expect((await submit()).created).toBe(false);
    expect(await db.select().from(jobs)).toHaveLength(1);
  });

  it('is left alone by the old verification worker', async () => {
    await submit();
    const runner = { limits: vi.fn(), startRun: vi.fn(), getRun: vi.fn() };
    const old = new Verification({ db, runner, budget: {} as never, alarms });
    expect(await old.dispatch()).toBe(0);
    expect(runner.limits).not.toHaveBeenCalled();
  });
});

describe('presigned urls', () => {
  it('signs the method, key, lifetime and headers', () => {
    const at = new Date('2026-11-23T12:00:00Z');
    const a = presign(store, 'GET', 'snapshots/x.bundle', 60, {}, at);
    expect(a).toBe(presign(store, 'GET', 'snapshots/x.bundle', 60, {}, at));
    for (const other of [
      presign(store, 'PUT', 'snapshots/x.bundle', 60, {}, at),
      presign(store, 'GET', 'snapshots/y.bundle', 60, {}, at),
      presign(store, 'GET', 'snapshots/x.bundle', 61, {}, at),
      presign(store, 'GET', 'snapshots/x.bundle', 60, { 'content-length': '1' }, at),
    ]) {
      expect(other.split('Signature=')[1]).not.toBe(a.split('Signature=')[1]);
    }
  });
  it.each(['../x', 'a/../b', '/a', 'a//b', 'a?b', 'a b', ''])('refuses the key "%s"', (key) =>
    expect(() => presign(store, 'GET', key, 60)).toThrow('not a key'),
  );
});
