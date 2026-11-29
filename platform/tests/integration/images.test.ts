/** Copies of verifiers' images, and which verifiers take markets. */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifiers } from '@/db/schema';
import { images, outbox } from '@/db/verify-schema';
import { ImageLease, Lease, Manifest } from '@/lib/contract';
import { copyAgain, expireImages, imagesState, refusedImage, wantImages } from '@/server/compute/images';
import { startRun } from '@/server/compute/queue';
import { handle, registerNode, type Deps } from '@/verify-worker/app';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, resetDatabase } from './helpers';

const sha = (c: string) => c.repeat(64);
const image = (c: string) => `ghcr.io/x/y@sha256:${sha(c)}`;
const small = { cpus: 1, memoryMb: 128, diskMb: 16 };
const raw = (first = image('a'), second = image('b')) => ({
  version: 1,
  name: 'x',
  groups: { g: { min: small, default: small } },
  entrypoints: {
    verify: {
      inputs: ['challenge', 'submission'],
      steps: [
        { name: 'one', group: 'g', image: first, command: ['x'], limits: { pids: 8 } },
        { name: 'two', group: 'g', image: second, command: ['x'], limits: { pids: 8 }, check: true },
      ],
    },
  },
});
const manifest = Manifest.parse(raw());

let now: Date;
let deps: Deps;
let token: string;

/** The store has everything, ten bytes each. */
const stored = (async () => new Response(null, { headers: { 'content-length': '10' } })) as unknown as typeof fetch;

beforeEach(async () => {
  await resetDatabase();
  now = new Date();
  const store = { endpoint: 'https://acct.r2.example', bucket: 'b', accessKeyId: 'AK', secretAccessKey: 'SK' };
  deps = { db, secret: 's'.repeat(40), store, now: () => now, send: stored };
  token = await registerNode(
    db,
    'f',
    new Date(now.getTime() + 1e8),
    { cpus: 2, memoryMb: 7000, diskMb: 20_000 },
    'fetch',
  );
});
afterEach(() => void delete process.env.VERIFIER_AUTHORS);
afterAll(closePool);

const post = (path: string, auth: string, body: unknown = {}) =>
  handle(
    new Request(`https://verify.test${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${auth}` },
      body: JSON.stringify(body),
    }),
    deps,
  );
const want = (...names: string[]) => wantImages(db, names, now);
const lease = async () => ImageLease.parse(await (await post('/v1/images', token)).json());
const digest = (l: ImageLease) => l.image.split(':').at(-1)!;
const tell = async (l: ImageLease, report: unknown) =>
  (await post(`/v1/images/${digest(l)}/report`, l.token, { leaseNo: l.leaseNo, report })).status;
const copied = (c: string) => ({ kind: 'copied', sha256: sha(c), bytes: 10 });
const copyAll = async () => {
  for (const c of ['7', '8']) await tell(await lease(), copied(c));
};

describe('copying images', () => {
  it('is done once for each, and then every node reads the copy', async () => {
    await want(image('a'), image('b'));
    await want(image('a'));
    expect((await imagesState(db, manifest)).state).toBe('preparing');
    const first = await lease();
    const file = { sha256: sha('7'), bytes: 10 };
    const { url } = await (await post(`/v1/images/${digest(first)}/upload`, first.token, { leaseNo: 1, file })).json();
    expect(new URL(url).pathname).toBe(`/b/images/${digest(first)}/${sha('7')}.tar`);
    expect(await tell(first, copied('7'))).toBe(200);
    expect((await imagesState(db, manifest)).state).toBe('preparing');
    await tell(await lease(), copied('8'));
    expect((await imagesState(db, manifest)).state).toBe('ready');
    expect((await post('/v1/images', token)).status).toBe(204);

    const compute = await registerNode(db, 'c', new Date(now.getTime() + 1e8), {
      cpus: 2,
      memoryMb: 7000,
      diskMb: 20_000,
    });
    const payload = { manifest, params: {}, inputs: {}, resources: {} };
    const accountId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await startRun(db, { accountId, subject: 's', entrypoint: 'verify', payload }, now);
    const job = Lease.parse(await (await post('/v1/lease', compute)).json());
    expect(Object.keys(job.images).sort()).toEqual([sha('a'), sha('b')]);
    expect(job.images[digest(first)]).toMatchObject({ sha256: sha('7') });
  });

  it('is believed only when it is in the store', async () => {
    await want(image('a'));
    const l = await lease();
    expect(await tell(l, { ...copied('7'), bytes: 11 })).toBe(400);
    expect((await db.select().from(images))[0].status).toBe('leased');
    expect(await tell(l, copied('7'))).toBe(200);
  });

  it('is for fetch nodes, and for the lease’s own image', async () => {
    const compute = await registerNode(db, 'c', new Date(now.getTime() + 1e8), small);
    await want(image('a'), image('b'));
    expect((await post('/v1/images', compute)).status).toBe(401);
    const l = await lease();
    const other = digest(l) === sha('a') ? sha('b') : sha('a');
    expect((await post(`/v1/images/${other}/report`, l.token, { leaseNo: 1, report: copied('7') })).status).toBe(401);
    expect((await post(`/v1/images/${digest(l)}/report`, l.token, { leaseNo: 2, report: copied('7') })).status).toBe(
      401,
    );
    expect(await tell(l, { kind: 'copied', sha256: sha('7'), bytes: 1e12 })).toBe(400);
  });

  it('is tried again when its node is lost, and then fails', async () => {
    await want(image('a'));
    for (let i = 0; i < 3; i++) {
      await lease();
      now = new Date(now.getTime() + 2 * 3_600_000);
      expect(await expireImages(db, now)).toBe(1);
    }
    expect((await post('/v1/images', token)).status).toBe(204);
    expect((await db.select().from(images))[0]).toMatchObject({ status: 'failed', error: 'image_failed' });
    // Asking again tries again.
    await want(image('a'));
    expect((await lease()).leaseNo).toBe(4);
  });

  it('comes from public registries only', () => {
    expect(refusedImage(image('a'))).toBeNull();
    for (const bad of ['10.0.0.1/x', 'localhost:5000/x', 'evil.test/x', 'busybox', 'ghcr.io.evil.test/x']) {
      expect(refusedImage(`${bad}@sha256:${sha('a')}`)).toContain('images must be on');
    }
  });
});

describe('a verifier', () => {
  const body = (over: object = {}) => ({
    name: 'Mine',
    locator: {
      git: { repoUrl: 'https://github.com/x/v', commit: '1'.repeat(40), sha256: sha('1') },
      folder: 'v',
      image: image('a'),
    },
    manifest: raw(),
    ...over,
  });
  const market = async (trader: string, verifier: string) => {
    const challenge = await makeChallenge('collatz');
    return api('POST', '/markets', {
      token: trader,
      body: { challenge: challenge.id, verifier, dueAt: new Date(Date.now() + 86_400_000).toISOString() },
    });
  };

  it('takes markets once its images are copied', async () => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const made = await api('POST', '/verifiers', { token: admin.token, body: body() });
    expect(made.body).toMatchObject({ state: 'preparing' });
    expect((await market(admin.token, made.body.slug)).body.error.code).toBe('verifier_not_ready');
    await copyAll();
    expect((await api('GET', `/verifiers/${made.body.slug}`)).body.state).toBe('ready');
    const challenge = await api('GET', '/markets');
    expect(challenge.body.items).toEqual([]);
  });

  it('from before there were copies gets them when a market wants it', async () => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const made = await api('POST', '/verifiers', { token: admin.token, body: body() });
    await db.delete(images);
    expect((await market(admin.token, made.body.slug)).body.error.code).toBe('verifier_not_ready');
    await copyAll();
    expect((await api('GET', `/verifiers/${made.body.slug}`)).body.state).toBe('ready');
  });

  it('that is too large, or already there, asks for nothing', async () => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const huge = raw();
    huge.entrypoints.verify.steps[0].command = Array.from({ length: 50 }, () => 'x'.repeat(1000));
    const many = { ...huge, entrypoints: { ...huge.entrypoints } } as Record<string, unknown>;
    (many.entrypoints as Record<string, unknown>).other = {
      inputs: ['submission'],
      steps: Array.from({ length: 5 }, (_, i) => ({ ...huge.entrypoints.verify.steps[0], name: `s${i}` })),
    };
    const post_ = (manifest: unknown) => api('POST', '/verifiers', { token: admin.token, body: body({ manifest }) });
    expect((await post_(many)).status).toBe(400);
    expect(await db.select().from(images)).toEqual([]);
    expect((await post_(raw())).status).toBe(201);
    await tell(await lease(), { kind: 'refused', error: 'image_not_found' });
    expect((await post_(raw())).status).toBe(409);
    expect(await db.select().from(images).where(eq(images.status, 'failed'))).toHaveLength(1);
  });

  it('whose image can’t be copied takes none, and says why', async () => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const made = await api('POST', '/verifiers', { token: admin.token, body: body() });
    await tell(await lease(), { kind: 'refused', error: 'image_not_found' });
    const seen = (await api('GET', `/verifiers/${made.body.slug}`)).body;
    expect(seen).toMatchObject({ state: 'failed' });
    expect(seen.stateReason).toContain('image_not_found');
    expect((await market(admin.token, made.body.slug)).body.error.code).toBe('verifier_unusable');
  });

  it('can be blocked by an admin, and allowed again', async () => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const trader = await personWithToken('trader');
    const { slug } = (await api('POST', '/verifiers', { token: admin.token, body: body() })).body;
    await copyAll();
    const block = (t: string, reason: string | null) =>
      api('PUT', `/verifiers/${slug}/block`, { token: t, body: { reason } });
    expect((await block(trader.token, 'x')).status).toBe(403);
    expect((await block(admin.token, 'dishonest')).body).toMatchObject({ state: 'blocked', stateReason: 'dishonest' });
    expect((await market(admin.token, slug)).body.error.code).toBe('verifier_unusable');
    expect((await block(admin.token, null)).body.state).toBe('ready');
  });

  it('is registered by admins, or by everybody when the platform says so, a few a day', async () => {
    const trader = await personWithToken('trader');
    const register = (i: number, over: object = {}) =>
      api('POST', '/verifiers', {
        token: trader.token,
        body: body({ locator: { ...body().locator, folder: `v${i}` }, ...over }),
      });
    expect((await register(0)).status).toBe(403);
    process.env.VERIFIER_AUTHORS = 'everyone';
    expect((await register(0, { manifest: undefined })).status).toBe(400);
    expect((await register(0, { manifest: raw('evil.test/x@sha256:' + sha('a')) })).status).toBe(400);
    for (let i = 0; i < 5; i++) expect((await register(i)).status).toBe(201);
    expect((await register(5)).status).toBe(429);
    await db.update(verifiers).set({ createdAt: new Date(Date.now() - 2 * 86_400_000) });
    expect((await register(6)).status).toBe(201);
    expect(await db.select().from(images).where(eq(images.status, 'queued'))).toHaveLength(2);
  });
});

it('a copy that isn’t what it should be is made again', async () => {
  await wantImages(db, [image('a'), image('b')], now);
  await copyAll();
  const run = {
    accountId: crypto.randomUUID(),
    entrypoint: 'verify',
    payload: { manifest, params: {}, inputs: {}, resources: {} },
  };
  await startRun(db, { ...run, subject: 'x' }, now);
  const compute = await registerNode(db, 'c', new Date(now.getTime() + 1e8), {
    cpus: 2,
    memoryMb: 7000,
    diskMb: 20_000,
  });
  const status = async () =>
    (
      await db
        .select()
        .from(images)
        .where(eq(images.digest, sha('a')))
    )[0];
  const bad = (await status()).sha256!;
  const tell = async (badCopy: object, node = compute) => {
    const l = Lease.parse(await (await post('/v1/lease', node)).json());
    await post(`/v1/jobs/${l.jobId}/failed`, l.token, { leaseNo: l.leaseNo, badCopy });
  };
  // Only the copy it got, and of an image it was given.
  await tell({ digest: sha('a'), sha256: sha('9') });
  expect((await status()).status).toBe('done');
  // Of a copy that isn't the one in use, the job goes to another node first (#23).
  expect((await post('/v1/lease', compute)).status).toBe(204);
  const other = await registerNode(db, 'c2', new Date(now.getTime() + 1e8), {
    cpus: 2,
    memoryMb: 7000,
    diskMb: 20_000,
  });
  await tell({ digest: sha('a'), sha256: bad }, other);
  expect(await status()).toMatchObject({ status: 'queued', sha256: null });
  expect(await db.select().from(outbox)).toMatchObject([{ kind: 'image.bad' }]);
  // Until it is there, nodes take the image from its registry.
  expect(Object.keys(Lease.parse(await (await post('/v1/lease', compute)).json()).images)).toEqual([sha('b')]);
  // After a few, for good.
  for (let i = 0; i < 2; i++) {
    await db
      .update(images)
      .set({ status: 'done', sha256: bad })
      .where(eq(images.digest, sha('a')));
    await db.transaction((tx) => copyAgain(tx, sha('a'), bad, now));
  }
  expect(await status()).toMatchObject({ status: 'done', sha256: null, bad: 3 });
  expect(await imagesState(db, manifest)).toEqual({ state: 'ready' });
});

// "a copy that isn’t what it should be is made again" calls `copyAgain` directly; this one goes through the
// nodes' routes: a compute node reports each bad copy, and a fetch node makes it again.
it('E8-1: an image whose copy was bad three times is taken from its registry from then on', async () => {
  await wantImages(db, [image('a'), image('b')], now);
  await copyAll();
  const run = {
    accountId: crypto.randomUUID(),
    entrypoint: 'verify',
    payload: { manifest, params: {}, inputs: {}, resources: {} },
  };
  await startRun(db, { ...run, subject: 'x' }, now);
  const compute = await registerNode(db, 'c', new Date(now.getTime() + 1e8), {
    cpus: 2,
    memoryMb: 7000,
    diskMb: 20_000,
  });
  const copyOfA = async () =>
    (
      await db
        .select()
        .from(images)
        .where(eq(images.digest, sha('a')))
    )[0].sha256;
  const leaseJob = async () => Lease.parse(await (await post('/v1/lease', compute)).json());
  for (const next of ['c', 'd', 'e']) {
    const l = await leaseJob();
    const badCopy = { digest: sha('a'), sha256: (await copyOfA())! };
    await post(`/v1/jobs/${l.jobId}/failed`, l.token, { leaseNo: l.leaseNo, badCopy });
    // A fetch node makes it again, and it is as bad as before.
    if (next !== 'e') expect(await tell(await lease(), copied(next))).toBe(200);
  }
  expect((await post('/v1/images', token)).status, 'a fourth copy is asked for').toBe(204);
  // Done, without a copy, and operators were told of each bad one.
  expect(
    (
      await db
        .select()
        .from(images)
        .where(eq(images.digest, sha('a')))
    )[0],
  ).toMatchObject({
    status: 'done',
    sha256: null,
    bad: 3,
  });
  expect((await db.select().from(outbox)).filter((o) => o.kind === 'image.bad')).toHaveLength(3);
  expect(await imagesState(db, manifest)).toEqual({ state: 'ready' });
  expect(Object.keys((await leaseJob()).images)).toEqual([sha('b')]);
});
