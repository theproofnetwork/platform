/** The verification Worker's routes, and from a submission to a resolved market, against a real Postgres. */
import { createHash, randomUUID } from 'node:crypto';
import { asc, eq, ne } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markets, outcomes, submissions, verificationEvidence, verifiers } from '@/db/schema';
import { fetches, fetchUsage, jobs, nodes, outbox, runs, steps, wallets } from '@/db/verify-schema';
import { Lease, Manifest, MAX_HELD_IMAGES, MAX_HELD_TREES, type StepReport } from '@/lib/contract';
import { LEAN } from '../../scripts/stand-in';
import { processOutbox } from '@/server/compute/outbox';
import { expire, MAX_RETRIES } from '@/server/compute/queue';
import { setWaker } from '@/server/compute/wake';
import { queueSnapshotter } from '@/server/snapshots/queue';
import { createMarket } from '@/server/engine';
import { copySubmission, createSubmission, finishSnapshots } from '@/server/submissions';
import { fakeSnapshotter, setSnapshotter, SnapshotError } from '@/server/snapshots';
import { settleDue } from '@/server/verification/outcome';
import { MemoryAlarms } from '@/server/verification/alarms';
import { EVERY_SUBMISSION, findEvidence } from '@/server/views';
import { handle, leaseToken, MAX_LEASE_BODY_BYTES, registerNode, type Deps } from '@/verify-worker/app';
import { presign } from '@/verify-worker/presign';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, imagesCopied, resetDatabase } from './helpers';

const sha = 'a'.repeat(64);
const FOUR = { cpus: 4, memoryMb: 16_384, diskMb: 1000 };
const stepOf = (name: string, group: string, inputs: string[], more: object = {}) => ({
  name,
  group,
  image: `x/y@sha256:${sha}`,
  command: ['x'],
  inputs,
  limits: { pids: 10 },
  ...more,
});
const manifestOf = (steps: unknown[]) =>
  Manifest.parse({
    version: 1,
    name: 'fake',
    parameters: LEAN,
    groups: { g: { min: FOUR, default: FOUR }, h: { min: FOUR, default: FOUR } },
    entrypoints: { verify: { inputs: ['challenge', 'submission'], steps } },
  });
const manifest = manifestOf([stepOf('judge', 'g', ['job.challenge', 'job.submission'], { check: true })]);
const twoGroups = manifestOf([
  stepOf('build', 'g', ['job.submission'], {
    outputs: [
      { name: 'export', maxBytes: 100 },
      { name: 'own', maxBytes: 100 },
    ],
  }),
  stepOf('judge', 'h', ['build.export', 'job.challenge'], { check: true }),
]);
const store = {
  endpoint: 'https://acct.r2.example',
  bucket: 'b',
  accessKeyId: 'AK',
  secretAccessKey: 'the-secret-key',
};
let now: Date;
let deps: Deps;
let token: string;
let marketId: string;
let proverId: string;

beforeEach(async () => {
  await resetDatabase();
  now = new Date();
  deps = { db, secret: 's'.repeat(40), store, now: () => now };
  token = await registerNode(db, 'node-1', new Date(now.getTime() + 3_600_000), FOUR);
  const challenge = await makeChallenge('collatz');
  await db.update((await import('@/db/schema')).challenges).set({ bundleSha256: 'c'.repeat(64) });
  const verifier = await makeVerifier();
  await db.update(verifiers).set({ manifest }).where(eq(verifiers.id, verifier.id));
  await imagesCopied(manifest);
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
/** A submission, copied now as the minute's `finishSnapshots` would (issue #144: it is stored being copied). */
const submit = async (n = 1) => {
  const made = await createSubmission({
    marketId,
    accountId: proverId,
    locator: {
      git: { repoUrl: 'https://github.com/example/solution', commit: String(n).padStart(40, '0') },
      params: { module: 'Solution' },
    },
  });
  return { ...made, submission: await copySubmission(made.submission.id, db) };
};
const at = (input: Lease['inputs'][string]) => {
  if (!('url' in input)) throw new Error('not in the store');
  return input;
};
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
    expect(Object.keys(lease.inputs).sort()).toEqual(['job.challenge', 'job.submission']);
    expect(lease.keep).toEqual([]);
    expect(lease.resources).toEqual(FOUR);
    expect(at(lease.inputs['job.challenge']).url).toContain(`/b/snapshots/${'c'.repeat(64)}.bundle?`);
    expect(lease.params).toMatchObject({ submission: { params: { module: 'Solution' } } });
    expect(JSON.stringify(lease)).not.toContain('the-secret-key');
    expect((await db.select().from(nodes))[0].lastSeenAt).not.toBeNull();
  });

  it('answers 204 when there is nothing to do', async () => expect((await post('/v1/lease', token)).status).toBe(204));

  it('keeps what a node says it has unpacked, capped and only hashes (#23)', async () => {
    const hashes = (n: number, from: number) =>
      Array.from({ length: n }, (_, i) => (from + i).toString(16).padStart(64, '0'));
    const images = [...hashes(70, 0), 'x', 7];
    const trees = [...hashes(300, 1000), '../etc'];
    expect((await post('/v1/lease', token, { images, trees, more: 'ignored' })).status).toBe(204);
    const [node] = await db.select().from(nodes);
    expect(node.heldImages).toEqual(hashes(64, 0));
    expect(node.heldTrees).toEqual(hashes(256, 1000));
    expect(node.heldAt).toEqual(now);
  });

  it('leases as before to a node that says nothing, or nothing that can be read (#23)', async () => {
    await post('/v1/lease', token, { images: [sha] });
    for (const body of ['not json', JSON.stringify({ images: 'all' })]) {
      const res = await handle(
        new Request('https://verify.test/v1/lease', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body,
        }),
        deps,
      );
      expect(res.status).toBe(204);
      expect((await db.select().from(nodes))[0]).toMatchObject({ heldImages: [], heldTrees: [] });
    }
    await submit();
    expect((await post('/v1/lease', token)).status).toBe(200);
  });

  it('refuses a lease request over its own limit, without reading what it says (#23)', async () => {
    const most = (n: number) => Array.from({ length: n }, (_, i) => i.toString(16).padStart(64, '0'));
    // As much as a node may say fits well within it.
    const full = { images: most(MAX_HELD_IMAGES), trees: most(MAX_HELD_TREES) };
    expect(JSON.stringify(full).length).toBeLessThan(MAX_LEASE_BODY_BYTES / 2);
    expect((await post('/v1/lease', token, full)).status).toBe(204);
    // 100,000 short strings, well below the 4 MB other routes take, aren't read at all.
    const flood = { images: [sha], trees: Array.from({ length: 100_000 }, () => 'x') };
    expect((await post('/v1/lease', token, flood)).status).toBe(413);
    // Nor when it doesn't say how long it is.
    const unsized = new Request('https://verify.test/v1/lease', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(JSON.stringify({ images: [sha], pad: 'x'.repeat(MAX_LEASE_BODY_BYTES) })));
          c.close();
        },
      }),
      duplex: 'half',
    } as RequestInit);
    expect((await handle(unsized, deps)).status).toBe(413);
    const [node] = await db.select().from(nodes);
    expect(node.heldImages).toEqual(full.images);
  });

  it('gives a node that says it has everything the same inputs to check by hash (#23)', async () => {
    await submit(1);
    await submit(2);
    const other = await registerNode(db, 'node-2', new Date(now.getTime() + 3_600_000), FOUR);
    const said = Lease.parse(await (await post('/v1/lease', token, { images: [sha], trees: ['c'.repeat(64)] })).json());
    const silent = Lease.parse(await (await post('/v1/lease', other)).json());
    expect(said.jobId).not.toBe(silent.jobId);
    // What is given with a hash is checked by the node, whatever it said it has.
    const hashes = (l: Lease) => [
      Object.keys(l.inputs).sort(),
      at(l.inputs['job.challenge']).sha256,
      at(l.inputs['job.challenge']).tree,
      l.images,
    ];
    expect(hashes(said)).toEqual(hashes(silent));
    expect(at(said.inputs['job.challenge']).sha256).toBe('c'.repeat(64));
  });

  it.each([
    ['no token', async () => null],
    ['a wrong token', async () => `pxn_${'x'.repeat(43)}`],
    ['a lease token', async () => leaseToken(deps.secret, randomUUID(), 1)],
    ['an expired node', async () => registerNode(db, 'old', new Date(now.getTime() - 1), FOUR)],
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
});

describe('a leased job', () => {
  it.each(['heartbeat', 'uploads', 'report', 'failed'])('refuses %s with another token', async (action) => {
    await submit();
    const lease = await leased();
    const body = { leaseNo: 1, files: [], report: report('accept') };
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
    await expire(db, { now });
    now = new Date(now.getTime() + 3_600_000);
    await db.update(nodes).set({ expiresAt: new Date(now.getTime() + 86_400_000) });
    expect((await leased()).leaseNo).toBe(2);
    expect(
      (await post(`/v1/jobs/${lease.jobId}/report`, lease.token, { leaseNo: 1, report: report('accept') })).status,
    ).toBe(409);
  });

  it('gets upload links for logs of its own steps only, tied to their bytes', async () => {
    await submit();
    const lease = await leased();
    const ask = (step: string, bytes = 3) =>
      post(`/v1/jobs/${lease.jobId}/uploads`, lease.token, {
        leaseNo: 1,
        files: [{ kind: 'log', step, sha256: sha, bytes }],
      });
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
    expect((await db.select().from(runs))[0].result).toMatchObject({ outcome: 'ran', verdict: 'rejected' });
  });

  it('gives nothing to a machine with another executor than today’s', async () => {
    await submit();
    await db.update(nodes).set({ bundle: 'old' });
    deps.bundle = 'new';
    expect((await post('/v1/lease', token)).status).toBe(204);
    await db.update(nodes).set({ bundle: 'new' });
    expect((await post('/v1/lease', token)).status).toBe(200);
  });

  it('refuses a report with text that can’t be stored', async () => {
    await submit();
    const lease = await leased();
    const made = report('accept');
    for (const value of [{ x: 'a\0b' }, { 'a\0b': 1 }, ['\ud800']]) {
      const outputs = [{ name: 'o', sha256: sha, bytes: 1, value }];
      const steps = made.steps.map((s) => ({ ...s, outputs }));
      const res = await post(`/v1/jobs/${lease.jobId}/report`, lease.token, { leaseNo: 1, report: { steps } });
      expect([res.status, (await res.json()).error.code]).toEqual([400, 'unstorable']);
    }
    // Anything else isn't the steps' fault.
    const steps = made.steps.map((s) => ({ ...s, took: 'x'.repeat(501) }));
    const res = await post(`/v1/jobs/${lease.jobId}/report`, lease.token, { leaseNo: 1, report: { steps } });
    expect([res.status, (await res.json()).error.code]).toEqual([400, 'invalid_body']);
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
      now = new Date(now.getTime() + 900_000);
      await db.update(wallets).set({ freeMicro: before, freeAt: now });
    }
    const lease = await leased();
    now = new Date(now.getTime() + 60_000);
    await post(`/v1/jobs/${lease.jobId}/failed`, lease.token, { leaseNo: 3 });
    // A minute of compute, less what refilled meanwhile.
    expect(before - (await balance()) > 3_900n).toBe(true);
  });

  it('logs why a node failed a job, as a word from its list', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logged = () => warn.mock.calls.map(([line]) => JSON.parse(String(line)) as { cause?: string }).at(-1);
    await submit();
    let lease = await leased();
    await post(`/v1/jobs/${lease.jobId}/failed`, lease.token, { leaseNo: 1, cause: 'no_room' });
    expect(logged()).toMatchObject({ msg: 'job failed on its node', jobId: lease.jobId, cause: 'no_room' });
    now = new Date(now.getTime() + 900_000);
    lease = await leased();
    await post(`/v1/jobs/${lease.jobId}/failed`, lease.token, { leaseNo: 2, cause: '<script>' });
    expect(logged()?.cause).toBe('error');
  });

  it('charges nothing for a node without room, counts the node as for any failure, and stalls when it repeats', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await submit();
    await db.update(nodes).set({ expiresAt: new Date(now.getTime() + 86_400_000) });
    const balance = async () => (await db.select().from(wallets))[0].freeMicro;
    for (let n = 1; n <= MAX_RETRIES + 1; n++) {
      const before = await balance();
      const lease = await leased();
      // A minute ran: a node's failure after the first would be charged for it (some 1,900 µ).
      now = new Date(now.getTime() + 60_000);
      await post(`/v1/jobs/${lease.jobId}/failed`, lease.token, { leaseNo: n, cause: 'no_room' });
      // All of it back, or as much as fits under the cap the wallet refilled to meanwhile.
      expect(await balance(), `try ${n}`).toBeGreaterThanOrEqual(before);
      // Counted against it only if the job ends well elsewhere.
      expect((await job()).failedOn).toEqual(['node-1']);
      now = new Date(now.getTime() + 3_600_000);
    }
    expect((await job()).status).toBe('stalled');
    const fresh = new MemoryAlarms();
    await processOutbox(db, fresh);
    expect((await submission()).status).toBe('stalled');
    expect(fresh.raised).toContainEqual(expect.objectContaining({ kind: 'retries_exhausted' }));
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
    const body = { leaseNo: 1, pad: 'x'.repeat(4_000_001) };
    expect((await post(`/v1/jobs/${lease.jobId}/report`, lease.token, body)).status).toBe(413);
  });

  it('answers 404 to anything else', async () => {
    expect((await post('/v1/nodes', token, {})).status).toBe(404);
    expect((await post('/v1/jobs/../lease/report', token, {})).status).toBe(404);
    expect((await handle(new Request('https://verify.test/v1/lease'), deps)).status).toBe(404);
  });
});

describe('two groups', () => {
  beforeEach(async () => {
    await db.update(verifiers).set({ manifest: twoGroups });
    await imagesCopied(twoGroups);
  });
  const built = {
    step: 'build',
    end: { kind: 'exited', code: 0 },
    outputs: [{ name: 'export', sha256: sha, bytes: 5 }],
  };

  it('hands a file from one node to the next through the store', async () => {
    await submit();
    const first = await leased();
    expect(first.steps.map((s) => s.name)).toEqual(['build']);
    expect(first.keep).toEqual(['build.export']);
    expect(Object.keys(first.inputs)).toEqual(['job.submission']);
    const files = [{ kind: 'output', ref: 'build.export', sha256: sha, bytes: 5 }];
    const { uploads } = await (
      await post(`/v1/jobs/${first.jobId}/uploads`, first.token, { leaseNo: 1, files })
    ).json();
    const key = new URL(uploads[0].url).pathname;
    expect(key).toMatch(new RegExp(`^/b/work/[0-9a-f-]{36}/build\\.export\\.${sha}$`));
    await post(`/v1/jobs/${first.jobId}/report`, first.token, { leaseNo: 1, report: { steps: [built] } });

    const second = await leased();
    expect(second.steps.map((s) => s.name)).toEqual(['judge']);
    expect(Object.keys(second.inputs).sort()).toEqual(['build.export', 'job.challenge']);
    expect(at(second.inputs['build.export']).sha256).toBe(sha);
    expect(new URL(at(second.inputs['build.export']).url).pathname).toBe(key);
    // The first lease's token is no good any more, for anything.
    expect((await post(`/v1/jobs/${first.jobId}/uploads`, first.token, { leaseNo: 1, files })).status).toBe(409);
    await post(`/v1/jobs/${second.jobId}/report`, second.token, { leaseNo: 1, report: report('accept') });
    await processOutbox(db, alarms);
    expect((await submission()).status).toBe('passed');
  });

  it.each([
    ['one no other group reads', { kind: 'output', ref: 'build.own', sha256: sha, bytes: 5 }],
    ['one of another group', { kind: 'output', ref: 'judge.x', sha256: sha, bytes: 5 }],
    ['one that is too large', { kind: 'output', ref: 'build.export', sha256: sha, bytes: 101 }],
    ['a log of another group', { kind: 'log', step: 'judge', sha256: sha, bytes: 5 }],
    ['a path', { kind: 'output', ref: '../x.y', sha256: sha, bytes: 5 }],
  ])('gives no upload link for %s', async (_, file) => {
    await submit();
    const l = await leased();
    expect((await post(`/v1/jobs/${l.jobId}/uploads`, l.token, { leaseNo: 1, files: [file] })).status).toBe(400);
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
    const evidence = await findEvidence(s.id, EVERY_SUBMISSION, db);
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
    const [good] = await db.select().from(runs);
    const [bad] = await db
      .insert(runs)
      .values({ ...good, id: undefined, subject: `submission:${randomUUID()}`, result: null })
      .returning();
    await db.insert(outbox).values({ kind: 'run.done', runId: bad.id, createdAt: now });
    await processOutbox(db, alarms);
    const rows = await db.select().from(outbox);
    expect(rows.find((o) => o.runId === good.id)?.processedAt).not.toBeNull();
    expect(rows.find((o) => o.runId === bad.id)).toMatchObject({ processedAt: null, tries: 1 });
    await db.insert(outbox).values({ kind: 'spend.half', createdAt: now });
    // Though it is older.
    expect(await processOutbox(db, alarms, 1)).toBe(1);
    // Operators hear of it once.
    for (let i = 0; i < 12; i++) await processOutbox(db, alarms);
    expect(alarms.raised.filter((a) => a.kind === 'outbox_stuck')).toHaveLength(1);
  });

  it('counts every try of an event handled twice at once, and alarms once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const alarms = new MemoryAlarms();
    await submit();
    await finish('accept');
    await processOutbox(db, alarms);
    const [good] = await db.select().from(runs);
    const [bad] = await db
      .insert(runs)
      .values({ ...good, id: undefined, subject: `submission:${randomUUID()}`, result: null })
      .returning();
    await db.insert(outbox).values({ kind: 'run.done', runId: bad.id, createdAt: now });
    // The cron and a verdict, side by side.
    for (let i = 0; i < 6; i++) await Promise.all([processOutbox(db, alarms), processOutbox(db, alarms)]);
    const [row] = await db.select().from(outbox).where(eq(outbox.runId, bad.id));
    expect(row.tries).toBe(12);
    expect(alarms.raised.filter((a) => a.kind === 'outbox_stuck')).toHaveLength(1);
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
    await db.update(nodes).set({ expiresAt: new Date(now.getTime() + 86_400_000) });
    for (let n = 1; n <= MAX_RETRIES + 1; n++) {
      const lease = await leased();
      await post(`/v1/jobs/${lease.jobId}/failed`, lease.token, { leaseNo: n });
      now = new Date(now.getTime() + 3_600_000);
    }
    const fresh = new MemoryAlarms();
    await processOutbox(db, fresh);
    expect((await submission()).status).toBe('stalled');
    expect(fresh.raised).toContainEqual(expect.objectContaining({ kind: 'retries_exhausted' }));
    // It was our fault: the same can be submitted again.
    expect((await submit()).created).toBe(true);
  });

  it('queues one job per submission, and none when the submission fails to be made', async () => {
    await submit();
    expect((await submit()).created).toBe(false);
    expect(await db.select().from(jobs)).toHaveLength(1);
  });
});

describe('a submission of somebody else’s repository', () => {
  const by = (accountId: string) =>
    createSubmission({
      marketId,
      accountId,
      locator: {
        git: { repoUrl: 'https://github.com/example/solution', commit: '1'.repeat(40) },
        params: { module: 'S' },
      },
    });

  it('doesn’t stand in for theirs until it has a verdict', async () => {
    const other = (await makeTrader('other')).id;
    const first = await by(other);
    const mine = await by(proverId);
    expect(mine.created).toBe(true);
    expect((await by(proverId)).submission.id).toBe(mine.submission.id);
    // The other one can't pay: that is the other one's verdict only.
    await db.update(submissions).set({ status: 'couldnt_finish' }).where(eq(submissions.id, first.submission.id));
    await db.update(markets).set({ dueAt: new Date(Date.now() - 1) });
    expect(await settleDue(null, db)).toEqual([]);
    await db.update(submissions).set({ status: 'passed' }).where(eq(submissions.id, mine.submission.id));
    expect((await by(other)).submission.id).toBe(mine.submission.id);
  });

  it('is one, however the repository is spelled', async () => {
    const spelled = (repoUrl: string) =>
      createSubmission({
        marketId,
        accountId: proverId,
        locator: { git: { repoUrl, commit: '1'.repeat(40) }, params: { module: 'S' } },
      });
    const { submission: one } = await spelled('https://github.com/Example/Solution');
    for (const url of ['https://github.com/example/solution.git', 'https://github.com:443/example/SOLUTION']) {
      expect((await spelled(url)).submission.id).toBe(one.id);
    }
  });
});

describe('a submission whose copy takes long', () => {
  afterEach(() => setSnapshotter(fakeSnapshotter()));
  const busy = {
    take: async () => {
      throw new SnapshotError('snapshots_busy', 'wait');
    },
  };

  it('counts from when it was made, and holds the market', async () => {
    setSnapshotter(busy);
    const { submission: waiting } = await submit();
    expect(waiting.status).toBe('snapshotting');
    expect(await db.select().from(runs)).toEqual([]);
    await db.update(markets).set({ dueAt: new Date(Date.now() - 1) });
    expect(await settleDue(null, db)).toEqual([]);
    expect(await finishSnapshots(db)).toBe(0);
    setSnapshotter(fakeSnapshotter());
    expect(await finishSnapshots(db)).toBe(1);
    expect((await submission()).status).toBe('queued');
    expect(await db.select().from(runs)).toHaveLength(1);
    expect(await finishSnapshots(db)).toBe(0);
  });

  it('ends when the copy is refused, and needs a look when it never comes', async () => {
    setSnapshotter(busy);
    await submit(1);
    setSnapshotter({
      take: async () => {
        throw new SnapshotError('commit_not_found', 'no such commit');
      },
    });
    expect(await finishSnapshots(db)).toBe(1);
    expect(await submission()).toMatchObject({ status: 'couldnt_finish', reason: 'commit_not_found' });
    // Stored, then ended by its copy, like any other: the answer doesn't tell whether it was copied before (issue #144).
    expect((await submit(2)).submission).toMatchObject({ status: 'couldnt_finish', reason: 'commit_not_found' });
    setSnapshotter(busy);
    await submit(3);
    const after = (hours: number) => new Date(Date.now() + hours * 3_600_000);
    // Others may be before it. That is no verdict, and the market waits.
    await db.update(markets).set({ dueAt: new Date(Date.now() - 1) });
    const alarms = new MemoryAlarms();
    expect(await finishSnapshots(db, after(23), alarms)).toBe(0);
    expect(await finishSnapshots(db, after(25), alarms)).toBe(1);
    expect(alarms.raised).toMatchObject([{ kind: 'retries_exhausted' }]);
    expect((await db.select().from(submissions).orderBy(asc(submissions.createdAt))).map((s) => s.status)).toEqual([
      'couldnt_finish',
      'couldnt_finish',
      'stalled',
    ]);
    expect(await settleDue(null, db)).toEqual([]);
  });

  // The test "refuses a submission of an account whose day of fetching is used up, and ends one that waits"
  // checks the submission; this one checks that its market resolves at its due date, not a day later.
  it('RP8-1: whose account has used up its own day of copies doesn’t hold the market past its due date', async () => {
    setSnapshotter(queueSnapshotter({ waitMs: 0, db: () => db }));
    const due = new Date(Date.now() + 60_000);
    await db.update(markets).set({ dueAt: due });
    // Just before the due date. Its copy waits in the queue.
    const { submission: waits } = await submit();
    // Then the prover keeps fetch nodes busy for its whole day (20 minutes), with other repositories.
    await db.insert(fetchUsage).values({ accountId: proverId, forRun: false, ms: 21 * 60_000, at: new Date() });
    await expect(submit(2), 'refused at once').rejects.toMatchObject({ status: 429, code: 'too_many_snapshots' });
    const after = new Date(due.getTime() + 60_000);
    await finishSnapshots(db, after, new MemoryAlarms());
    expect((await db.select().from(submissions).where(eq(submissions.id, waits.id)))[0]).toMatchObject({
      status: 'couldnt_finish',
      reason: 'too_many_snapshots',
    });
    expect(await settleDue(null, db, after), 'markets resolved a minute after the due date').toEqual([marketId]);
  });

  it('can be one of a few of its account, also when many come at once', async () => {
    setSnapshotter(busy);
    const made = await Promise.allSettled([1, 2, 3, 4, 5, 6, 7, 8].map(submit));
    expect(made.filter((m) => m.status === 'fulfilled')).toHaveLength(5);
    expect(await db.select().from(submissions)).toHaveLength(5);
  });
});

describe('quota', () => {
  afterEach(() => setSnapshotter(fakeSnapshotter()));

  it('lets an account have ten open runs, also when many come at once', async () => {
    await Promise.allSettled([1, 2, 3, 4, 5].map(submit));
    await Promise.allSettled([6, 7, 8, 9].map(submit));
    const more = await Promise.allSettled([10, 11, 12, 13].map(submit));
    expect(await db.select().from(runs)).toHaveLength(10);
    expect(more.filter((m) => m.status === 'rejected').map((m) => (m as PromiseRejectedResult).reason.code)).toEqual(
      Array(3).fill('too_many_runs'),
    );
  });

  /** A submission whose copy is there, of an account with ten runs. */
  async function withoutRoom() {
    setSnapshotter(queueSnapshotter({ waitMs: 0, db: () => db }));
    const { submission: mine } = await submit(99);
    setSnapshotter(fakeSnapshotter());
    for (let i = 1; i <= 9; i++) await submit(i);
    // Its place is taken already.
    await expect(submit(10)).rejects.toMatchObject({ code: 'too_many_runs' });
    // A check of a challenge may take another one.
    const [one] = await db.select().from(runs).limit(1);
    await db.insert(runs).values({ ...one, id: randomUUID(), subject: 'challenge:x' });
    setSnapshotter(queueSnapshotter({ waitMs: 0, db: () => db }));
    const result = { sha256: sha, bundleSha256: 'b'.repeat(64), bytes: 5, keptFile: null };
    await db.update(fetches).set({ status: 'done', result });
    return mine;
  }

  it('has a submission that was copied meanwhile wait for room', async () => {
    const mine = await withoutRoom();
    expect(await finishSnapshots(db)).toBe(0);
    await db.update(runs).set({ status: 'done' });
    await db.update(jobs).set({ status: 'done' });
    expect(await finishSnapshots(db)).toBe(1);
    expect((await db.select().from(submissions).where(eq(submissions.id, mine.id)))[0].status).toBe('queued');
  });

  it('doesn’t have it wait forever', async () => {
    const mine = await withoutRoom();
    await db.update(submissions).set({ status: 'rejected' }).where(ne(submissions.id, mine.id));
    await db.update(markets).set({ dueAt: new Date(Date.now() - 1) });
    expect(await settleDue(null, db)).toEqual([]);
    expect(await finishSnapshots(db, new Date(Date.now() + 25 * 3_600_000))).toBe(1);
    const [ended] = await db.select().from(submissions).where(eq(submissions.id, mine.id));
    expect(ended).toMatchObject({ status: 'couldnt_finish', reason: 'too_many_runs' });
    // That is ours, not a verdict: it may be submitted again for 2 days, and then the market resolves (issue #85).
    expect((await db.select().from(markets))[0].status).toBe('open');
    const over = new Date(ended.decidedAt!.getTime() + 2 * 86_400_000 + 1_000);
    expect(await settleDue(null, db, over)).toHaveLength(1);
    expect((await db.select().from(markets))[0].status).toBe('resolved');
  });

  it('refuses a submission of an account whose day of fetching is used up, and ends one that waits', async () => {
    setSnapshotter(queueSnapshotter({ waitMs: 0, db: () => db }));
    const { submission: waits } = await submit(1);
    await db.insert(fetchUsage).values({ accountId: proverId, forRun: false, ms: 21 * 60_000, at: new Date() });
    await expect(submit(2)).rejects.toMatchObject({ status: 429, code: 'too_many_snapshots' });
    expect(await db.select().from(submissions)).toHaveLength(1);
    expect(await finishSnapshots(db)).toBe(1);
    expect((await db.select().from(submissions).where(eq(submissions.id, waits.id)))[0]).toMatchObject({
      status: 'couldnt_finish',
      reason: 'too_many_snapshots',
    });
  });

  it('starts what is copied however many of other accounts wait', async () => {
    setSnapshotter(queueSnapshotter({ waitMs: 0, db: () => db }));
    const { submission: mine } = await submit(1);
    for (let i = 0; i < 25; i++) {
      const { id: accountId } = await makeTrader(`other${i}`);
      const locator = {
        git: { repoUrl: 'https://github.com/example/other', commit: String(i).padStart(40, '1') },
        params: { module: 'S' },
      };
      await createSubmission({ marketId, accountId, locator, now: new Date(Date.now() - 60_000) });
    }
    const result = { sha256: sha, bundleSha256: 'b'.repeat(64), bytes: 5, keptFile: null };
    await db.update(fetches).set({ status: 'done', result }).where(eq(fetches.commit, mine.commit!));
    expect(await finishSnapshots(db)).toBe(1);
    expect((await db.select().from(submissions).where(eq(submissions.id, mine.id)))[0].status).toBe('queued');
  });

  // "has a submission that was copied meanwhile wait for room" and "doesn’t have it wait forever" cover a place
  // that something else took. This one checks that the place taken when it is stored holds while the copy waits.
  it('E8-3: a submission whose copy waits keeps its place among its account’s ten runs', async () => {
    setSnapshotter({
      take: async () => {
        throw new SnapshotError('snapshots_busy', 'wait');
      },
    });
    const { submission: waiting } = await submit(99);
    setSnapshotter(fakeSnapshotter());
    for (let i = 1; i <= 9; i++) await submit(i);
    await expect(submit(10), 'its place is taken').rejects.toMatchObject({ status: 429, code: 'too_many_runs' });
    // The copy is there now: it starts at once, without waiting for one of the nine to end.
    const alarms = new MemoryAlarms();
    expect(await finishSnapshots(db, new Date(), alarms)).toBe(1);
    const [row] = await db.select().from(submissions).where(eq(submissions.id, waiting.id));
    expect(row.status).toBe('queued');
    expect(alarms.raised).toEqual([]);
  });

  // "starts what is copied however many of other accounts wait" has others whose copy isn’t there; here the
  // others’ copies are there too, but their accounts have no room, and there are more of them than one call takes.
  it('E11A-1: starts what is copied however many copied ones of accounts without room wait', async () => {
    setSnapshotter(fakeSnapshotter());
    await submit(1);
    const [one] = await db.select().from(runs).limit(1);
    setSnapshotter(queueSnapshotter({ waitMs: 0, db: () => db }));
    const full: (typeof runs.$inferInsert)[] = [];
    for (let i = 0; i < 60; i++) {
      const { id: accountId } = await makeTrader(`full${i}`);
      const locator = {
        git: { repoUrl: 'https://github.com/example/other', commit: String(i).padStart(40, '1') },
        params: { module: 'S' },
      };
      const { submission } = await createSubmission({
        marketId,
        accountId,
        locator,
        now: new Date(Date.now() - 60_000),
      });
      // Its copy is asked for.
      await copySubmission(submission.id, db);
      // Then ten runs of its own take all its room.
      for (let r = 0; r < 10; r++)
        full.push({ ...one, id: randomUUID(), accountId, status: 'running', subject: `challenge:${i}:${r}` });
    }
    await db.insert(runs).values(full);
    const { submission: mine } = await submit(2);
    const result = { sha256: sha, bundleSha256: 'b'.repeat(64), bytes: 5, keptFile: null };
    await db.update(fetches).set({ status: 'done', result });
    expect(await finishSnapshots(db)).toBe(1);
    expect((await db.select().from(submissions).where(eq(submissions.id, mine.id)))[0].status).toBe('queued');
    expect(await db.select().from(submissions).where(eq(submissions.status, 'snapshotting'))).toHaveLength(60);
  });

  it('is promised once: what waits already counts', async () => {
    await db.insert(wallets).values({ accountId: proverId, freeMicro: 8_000n, freeAt: new Date(Date.now() + 1e6) });
    await submit(1);
    await expect(submit(2)).rejects.toMatchObject({ status: 402, code: 'quota_exhausted' });
    expect(await db.select().from(submissions)).toHaveLength(1);
  });
});

describe('what ended', () => {
  it('is told to the web app at once, and only then', async () => {
    const arrived = vi.fn();
    deps.arrived = arrived;
    await db.update(verifiers).set({ manifest: twoGroups });
    await imagesCopied(twoGroups);
    await submit();
    const first = await leased();
    const built = {
      step: 'build',
      end: { kind: 'exited', code: 0 },
      outputs: ['export', 'own'].map((name) => ({ name, sha256: sha, bytes: 5 })),
    };
    await post(`/v1/jobs/${first.jobId}/report`, first.token, { leaseNo: 1, report: { steps: [built] } });
    expect(arrived).not.toHaveBeenCalled();
    const second = await leased();
    await post(`/v1/jobs/${second.jobId}/report`, second.token, { leaseNo: 1, report: report('accept') });
    expect(arrived).toHaveBeenCalledTimes(1);
  });
});

describe('what waits for a machine', () => {
  it('is told when a submission comes and when its copy is asked for, but not for the next jobs of a run', async () => {
    const queued = vi.fn();
    deps.queued = queued;
    const wake = vi.fn(async () => {});
    setWaker(wake);
    try {
      await submit();
      expect(wake).toHaveBeenCalled();
      const l = await leased();
      expect(queued).not.toHaveBeenCalled();
      await post(`/v1/jobs/${l.jobId}/report`, l.token, { leaseNo: 1, report: report('accept') });
      expect(queued).not.toHaveBeenCalled();
      wake.mockClear();
      const copied = queueSnapshotter({ waitMs: 0, db: () => db });
      const ref = { repoUrl: 'https://github.com/example/new', commit: '7'.repeat(40) };
      await expect(copied.take(ref, undefined, proverId)).rejects.toMatchObject({ code: 'snapshots_busy' });
      expect(wake).toHaveBeenCalledTimes(1);
    } finally {
      setWaker(null);
    }
  });
});

describe('the end of a failed step’s log (#313)', () => {
  const planWith = (untrusted: boolean) =>
    manifestOf([
      stepOf('plan', 'g', ['job.submission'], { untrusted, outputs: [{ name: 'items', maxBytes: 100 }] }),
      stepOf('judge', 'h', ['plan.items', 'job.challenge'], { check: true }),
    ]);
  const log = [
    '+ /opt/px/plan /tmp/ws /tmp/overrides.json WindFireConfinement.Proof /tmp/plan.json',
    '\x1b[31mno module WindFireConfinement.Proof\x1b[0m',
    '',
  ].join('\n');
  const cause = 'no module WindFireConfinement.Proof';
  let asked: { method?: string; url: URL; range: string | null }[];
  /** The store: what it answers to a GET of a log. */
  const storeAnswers = (answer: () => Response | Promise<Response>) => {
    asked = [];
    deps.send = (async (url: string, init: RequestInit) => {
      asked.push({ method: init.method, url: new URL(url), range: new Headers(init.headers).get('range') });
      return answer();
    }) as typeof fetch;
  };
  const partial = (text: string, from = 0) =>
    new Response(text, {
      status: 206,
      headers: { 'content-range': `bytes ${from}-${from + text.length - 1}/${from + text.length}` },
    });
  /** A submission whose plan step fails with that log, reported by its node. */
  const reportFailure = async (manifest: Manifest, before?: () => Promise<void>) => {
    await db.update(verifiers).set({ manifest });
    await imagesCopied(manifest);
    const { submission: made } = await submit();
    await before?.();
    const l = await leased();
    const failed = { step: 'plan', end: { kind: 'exited', code: 1 }, outputs: [], log: { sha256: sha, bytes: 120 } };
    const res = await post(`/v1/jobs/${l.jobId}/report`, l.token, { leaseNo: 1, report: { steps: [failed] } });
    expect(res.status).toBe(200);
    return { id: made.id, jobId: l.jobId };
  };
  /** The same, and the submission once the outbox has acted on it. */
  const failPlan = async (manifest: Manifest) => {
    const { id, jobId } = await reportFailure(manifest);
    await processOutbox(db, alarms);
    const [row] = await db.select().from(submissions).where(eq(submissions.id, id));
    return { id, jobId, row };
  };

  it('F-313-AC3: a step of submitted code that failed tells its submitter why, read from the end of its log', async () => {
    storeAnswers(() => partial(log));
    const { row, jobId } = await failPlan(planWith(true));
    expect(row).toMatchObject({
      status: 'couldnt_finish',
      reason: 'verifier_error',
      message: `Step "plan" failed. The end of its log:\n${log.split('\n')[0]}\n${cause}`,
    });
    // Only its end, by a signed range, of this lease's log.
    expect(asked).toHaveLength(1);
    expect(asked[0].method).toBe('GET');
    expect(asked[0].url.pathname).toBe(`/b/evidence/${jobId}/1/plan.log`);
    expect(asked[0].range).toBe('bytes=-4096');
    expect(asked[0].url.searchParams.get('X-Amz-SignedHeaders')).toBe('host;range');
  });

  it('F-313-AC3: only of a step of submitted code', async () => {
    storeAnswers(() => partial(log));
    expect((await failPlan(planWith(false))).row).toMatchObject({
      status: 'couldnt_finish',
      message: 'Step "plan" failed.',
    });
    expect(asked).toEqual([]);
  });

  it('F-313-AC3: only in a submission’s run, not in a challenge’s check', async () => {
    storeAnswers(() => partial(log));
    const subject = `challenge:${randomUUID()}:${randomUUID()}:0`;
    await reportFailure(planWith(true), async () => {
      await db.update(runs).set({ subject });
    });
    expect(asked).toEqual([]);
    const [kept] = await db.select().from(steps).where(eq(steps.name, 'plan'));
    expect(kept.report).not.toHaveProperty('tail');
    expect((await db.select().from(runs))[0].result).toMatchObject({ message: 'Step "plan" failed.' });
  });

  it('F-313-AC4: the submitter and admins read it through the API, also as evidence; to anyone else it is a 404', async () => {
    storeAnswers(() => partial(log));
    const bob = await personWithToken('bob');
    proverId = bob.account.id;
    const { id } = await failPlan(planWith(true));
    const admin = (await personWithToken('root', ['read', 'trade', 'admin'])).token;
    const stranger = (await personWithToken('carol')).token;
    for (const token of [bob.token, admin]) {
      const one = await api('GET', `/submissions/${id}`, { token });
      expect([one.status, one.body.message]).toEqual([200, expect.stringContaining(cause)]);
      const evidence = await api('GET', `/submissions/${id}/evidence`, { token });
      expect([evidence.status, evidence.body.verdict, evidence.body.message]).toEqual([
        200,
        'couldnt_finish',
        one.body.message,
      ]);
    }
    for (const token of [stranger, undefined]) {
      expect((await api('GET', `/submissions/${id}`, { token })).status).toBe(404);
      expect((await api('GET', `/submissions/${id}/evidence`, { token })).status).toBe(404);
    }
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ['answers an error', () => new Response('<Error/>', { status: 500 })],
    ['can’t be reached', () => Promise.reject(new Error('unreachable'))],
    ['ignores the range and sends more', () => new Response('x\n'.repeat(5000), { status: 200 })],
    ['sends more than the range', () => partial('x\n'.repeat(5000))],
  ])('F-313-AC5: takes the report all the same when the store %s, without a tail', async (_, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    storeAnswers(answer);
    expect((await failPlan(planWith(true))).row).toMatchObject({
      status: 'couldnt_finish',
      reason: 'verifier_error',
      message: 'Step "plan" failed.',
    });
  });
});

describe('a large upload', () => {
  const big = 2_000_000_000;
  const large = manifestOf([
    stepOf('build', 'g', ['job.submission'], { outputs: [{ name: 'export', maxBytes: big }] }),
    stepOf('judge', 'h', ['build.export', 'job.challenge'], { check: true }),
  ]);
  const file = { kind: 'output', ref: 'build.export', sha256: sha, bytes: big };
  let sent: { method?: string; url: URL; body?: unknown }[];
  const answers = (close: string) => {
    sent = [];
    deps.send = (async (url: string, init: RequestInit) => {
      const at = new URL(url);
      sent.push({ method: init.method, url: at, body: init.body });
      return new Response(at.searchParams.has('uploads') ? '<R><UploadId>up/1+x</UploadId></R>' : close);
    }) as typeof fetch;
  };
  const lease = async () => {
    await db.update(verifiers).set({ manifest: large });
    await imagesCopied(large);
    await submit();
    return leased();
  };
  const close = (l: Lease, over: object = {}) =>
    post(`/v1/jobs/${l.jobId}/uploaded`, l.token, {
      leaseNo: 1,
      upload: { file, uploadId: 'up/1+x', etags: Array.from({ length: 8 }, (_, i) => `e${i}`), ...over },
    });

  it('is opened here, sent in parts, and closed here', async () => {
    answers('<CompleteMultipartUploadResult/>');
    const l = await lease();
    const res = await post(`/v1/jobs/${l.jobId}/uploads`, l.token, { leaseNo: 1, files: [file] });
    const { multipart } = (await res.json()).uploads[0];
    expect(multipart).toMatchObject({ uploadId: 'up/1+x', partBytes: 256_000_000 });
    expect(multipart.urls).toHaveLength(8);
    const last = new URL(multipart.urls[7]).searchParams;
    expect([last.get('partNumber'), last.get('uploadId')]).toEqual(['8', 'up/1+x']);
    expect((await close(l)).status).toBe(200);
    expect(sent.map((s) => s.method)).toEqual(['POST', 'POST']);
    expect(sent[1].url.pathname).toBe(sent[0].url.pathname);
    expect(sent[1].body).toContain('<PartNumber>8</PartNumber><ETag>"e7"</ETag>');
  });

  it('isn’t there when the store says so, whatever its status', async () => {
    answers('<Error><Code>InvalidPart</Code></Error>');
    expect((await close(await lease())).status).toBe(400);
  });

  it('is closed only for what this job may store, with all its parts', async () => {
    answers('<CompleteMultipartUploadResult/>');
    const l = await lease();
    for (const over of [
      { etags: ['e'] },
      { etags: Array(8).fill('<x>') },
      { file: { ...file, ref: 'judge.export' } },
      { file: { ...file, bytes: big + 1 } },
      { uploadId: '' },
    ]) {
      expect((await close(l, over)).status).toBe(400);
    }
    expect(sent).toEqual([]);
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
