/** Fetch nodes: copying repositories into the snapshot store, against a real Postgres. */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { accounts } from '@/db/schema';
import { fetches, fetchUsage, nodes } from '@/db/verify-schema';
import { FetchLease } from '@/lib/contract';
import { askForFetch, expireFetches, FETCH_LEASE_MS, leaseFetch, runsFetchTooMuch } from '@/server/compute/fetches';
import { queueSnapshotter } from '@/server/snapshots/queue';
import { handle, registerNode, type Deps } from '@/verify-worker/app';
import { closePool, db, makeTrader, resetDatabase } from './helpers';

const sha = 'a'.repeat(64);
const ref = { repoUrl: 'https://github.com/example/x', commit: 'c'.repeat(40) };
const capacity = { cpus: 2, memoryMb: 1000, diskMb: 1000 };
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
  token = await registerNode(db, 'fetch-1', new Date(now.getTime() + 1e7), capacity, 'fetch');
});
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
const ask = (over: Partial<typeof ref> = {}, keep = '', account: string | null = null) =>
  askForFetch(db, { ...ref, ...over }, keep, account, now);
const leased = async () => FetchLease.parse(await (await post('/v1/fetches', token)).json());
const fetched = { kind: 'fetched', sha256: sha, bundleSha256: 'b'.repeat(64), bytes: 10, keptFile: 'theorem' };
const report = (l: FetchLease, r: unknown) =>
  post(`/v1/fetches/${l.fetchId}/report`, l.token, { leaseNo: l.leaseNo, report: r });

describe('fetch nodes', () => {
  it('copy a repository once, whoever asks and how often', async () => {
    await Promise.all([1, 2, 3, 4].map(() => ask()));
    expect(await db.select().from(fetches)).toHaveLength(1);
    const lease = await leased();
    expect(lease).toMatchObject({ ...ref, leaseNo: 1 });
    expect((await post('/v1/fetches', token)).status).toBe(204);
    expect((await report(lease, fetched)).status).toBe(200);
    expect(await ask()).toMatchObject({ state: 'ended', result: { sha256: sha, keptFile: 'theorem' } });
    expect((await post('/v1/fetches', token)).status).toBe(204);
  });

  it('and verifying nodes can’t do each other’s work', async () => {
    const compute = await registerNode(db, 'compute-1', new Date(now.getTime() + 1e7), capacity);
    await ask();
    expect((await post('/v1/fetches', compute)).status).toBe(401);
    expect((await post('/v1/lease', token)).status).toBe(401);
    expect((await db.select().from(nodes).where(eq(nodes.id, 'fetch-1')))[0].pool).toBe('fetch');
  });

  it('get an upload link for the snapshot store only, tied to the bytes', async () => {
    await ask();
    const l = await leased();
    const upload = (file: unknown, auth = l.token) =>
      post(`/v1/fetches/${l.fetchId}/upload`, auth, { leaseNo: 1, file });
    const answer = await (await upload({ sha256: sha, bytes: 10 })).json();
    expect(new URL(answer.url).pathname).toBe(`/b/snapshots/${sha}.bundle`);
    expect(answer.headers).toMatchObject({ 'content-length': '10', 'if-none-match': '*' });
    for (const bad of [{ sha256: '../x', bytes: 1 }, { sha256: sha, bytes: 100_000_001 }, {}]) {
      expect((await upload(bad)).status).toBe(400);
    }
    expect((await upload({ sha256: sha, bytes: 10 }, token)).status).toBe(401);
  });

  it('are refused when their lease is over, and the fetch is done again', async () => {
    await ask();
    const old = await leased();
    now = new Date(now.getTime() + FETCH_LEASE_MS);
    expect((await report(old, fetched)).status).toBe(409);
    expect(await expireFetches(db, now)).toBe(1);
    const again = await leased();
    expect(again.leaseNo).toBe(2);
    expect((await report(old, fetched)).status).toBe(409);
    expect((await report(again, fetched)).status).toBe(200);
  });

  it('give up after three failures on our side', async () => {
    await ask();
    for (let n = 1; n <= 3; n++) {
      const l = await leased();
      await post(`/v1/fetches/${l.fetchId}/failed`, l.token, { leaseNo: n });
    }
    expect(await ask()).toEqual({ state: 'ended', result: { error: 'snapshot_failed' } });
    expect((await post('/v1/fetches', token)).status).toBe(204);
  });

  it('try a refused repository again, but not at once', async () => {
    await ask();
    await report(await leased(), { kind: 'refused', error: 'commit_not_found' });
    expect(await ask()).toEqual({ state: 'ended', result: { error: 'commit_not_found' } });
    now = new Date(now.getTime() + 60_000);
    expect(await ask()).toEqual({ state: 'waiting' });
    await report(await leased(), fetched);
    expect(await ask()).toMatchObject({ state: 'ended', result: { sha256: sha } });
  });

  it('take no made-up error or size', async () => {
    await ask();
    const l = await leased();
    for (const bad of [{ kind: 'refused', error: 'x' }, { ...fetched, bytes: 0 }, { ...fetched, sha256: 'x' }, null]) {
      expect((await report(l, bad)).status).toBe(400);
    }
  });

  it('serve an account only so many at once', async () => {
    const account = '7434476e-e70d-4d74-82e0-d2fce96099f0';
    for (let i = 0; i < 5; i++)
      expect((await ask({ commit: String(i).repeat(40) }, '', account)).state).toBe('waiting');
    expect(await ask({ commit: '9'.repeat(40) }, '', account)).toEqual({ state: 'too_many' });
    // What it already asked for is still answered.
    expect((await ask({ commit: '0'.repeat(40) }, '', account)).state).toBe('waiting');
  });
});

describe('the platform account', () => {
  it('has no limit on its fetches (#252)', async () => {
    const { id } = await makeTrader('qedmarket');
    await db.update(accounts).set({ isPlatform: true }).where(eq(accounts.id, id));
    for (let i = 0; i < 12; i++) {
      expect((await ask({ commit: String(i).padStart(40, '0') }, '', id)).state).toBe('waiting');
    }
    // Nodes lease its fetches however long they have been busy with it today.
    await db.insert(fetchUsage).values({ accountId: id, forRun: false, ms: 10 ** 9, at: now });
    expect(await leaseFetch(db, now)).not.toBeNull();
    // Nor on the repositories its runs ask for (a run's fetch step): 500 a day for others.
    expect(await runsFetchTooMuch(db, id, now)).toBe(false);
  });
});

describe('the queue as a snapshotter', () => {
  const taker = (sleep: () => Promise<void>) =>
    queueSnapshotter({ db: () => db, sleep, waitMs: 9_000, everyMs: 3_000 });

  it('waits for a node and returns the snapshot', async () => {
    const taken = await taker(async () => {
      const res = await post('/v1/fetches', token);
      if (res.status === 200) await report(FetchLease.parse(await res.json()), fetched);
    }).take(ref, 'A.lean');
    expect(taken).toEqual({
      snapshot: { commit: ref.commit, sha256: sha, bundleSha256: 'b'.repeat(64) },
      keptFile: 'theorem',
      lineCount: null,
      // An older node's report: no browsable copy (#148), no word on submodules (#176).
      sources: null,
      submodule: null,
    });
  });

  it('#176: passes on the submodule a node found, which a dependency may have', async () => {
    const taken = await taker(async () => {
      const res = await post('/v1/fetches', token);
      if (res.status === 200) await report(FetchLease.parse(await res.json()), { ...fetched, submodule: 'vendor/sub' });
    }).take(ref);
    expect(taken.submodule).toBe('vendor/sub');
    expect((await db.select().from(fetches))[0].result).toMatchObject({ submodule: 'vendor/sub' });
  });

  it('asks the user to come back when no node is there yet, and then has it', async () => {
    await expect(taker(async () => {}).take(ref)).rejects.toMatchObject({ code: 'snapshots_busy' });
    await report(await leased(), fetched);
    expect((await taker(async () => {}).take(ref)).snapshot.sha256).toBe(sha);
  });

  it('says why a repository was refused', async () => {
    const t = taker(async () => {
      const res = await post('/v1/fetches', token);
      if (res.status === 200)
        await report(FetchLease.parse(await res.json()), { kind: 'refused', error: 'repository_too_large' });
    });
    await expect(t.take(ref)).rejects.toMatchObject({ code: 'repository_too_large' });
  });

  it('waits longer before each new try', async () => {
    const fail = async () => report(await leased(), { kind: 'refused', error: 'commit_not_found' });
    const minutes = (n: number) => (now = new Date(now.getTime() + n * 60_000));
    await ask();
    await fail();
    minutes(1);
    expect((await ask()).state).toBe('waiting');
    await fail();
    minutes(1);
    expect((await ask()).state).toBe('ended');
    minutes(1);
    expect((await ask()).state).toBe('waiting');
  });

  it('are limited per account and day', async () => {
    const account = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await db.insert(fetches).values(
      Array.from({ length: 100 }, (_, i) => ({
        accountId: account,
        repoUrl: `https://github.com/x/${i}`,
        commit: ref.commit,
        keepFile: '',
        status: 'done' as const,
        createdAt: now,
      })),
    );
    expect((await ask({}, '', account)).state).toBe('too_many');
    now = new Date(now.getTime() + 25 * 3_600_000);
    expect((await ask({}, '', account)).state).toBe('waiting');
  });

  // "says so when a day is used up, and the day ends however often one asks" asks again at the same time;
  // this one asks again late in the day, which is when the old `created_at: now` moved the day.
  it('RP8-1: count a failed fetch’s busy time on its own day, also when it is asked for again', async () => {
    const account = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const failed = { ...ref, repoUrl: 'https://github.com/x/slow' };
    // The account kept nodes busy for its whole day on a repository that failed.
    await db.insert(fetches).values({
      ...failed,
      accountId: account,
      keepFile: '',
      status: 'failed',
      result: { error: 'snapshot_failed' },
      createdAt: now,
      endedAt: now,
    });
    await db.insert(fetchUsage).values({ accountId: account, forRun: false, ms: 20 * 60_000, at: now });
    now = new Date(now.getTime() + 23 * 3_600_000);
    expect((await askForFetch(db, failed, '', account, now)).state, 'its day is still used up').toBe('too_many');
    // The day those 20 minutes were spent is over.
    now = new Date(now.getTime() + 2 * 3_600_000);
    expect((await ask({ repoUrl: 'https://github.com/x/new' }, '', account)).state, '25 hours later').toBe('waiting');
    expect((await leaseFetch(db, now))?.repoUrl, 'the one asked for again is served too').toBe(failed.repoUrl);
  });

  it('may keep nodes busy for so long per account and day', async () => {
    const account = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    for (let i = 0; i < 5; i++) {
      await ask({ repoUrl: `https://github.com/x/${i}` }, '', account);
      const l = await leased();
      now = new Date(now.getTime() + 250_000);
      await report(l, fetched);
    }
    expect((await ask({ repoUrl: 'https://github.com/x/9' }, '', account)).state).toBe('too_many');
    expect((await ask({ repoUrl: 'https://github.com/x/9' }, '', null)).state).toBe('waiting');
  });
});

it('a copy that came is told to both sides at once', async () => {
  const [arrived, queued] = [vi.fn(), vi.fn()];
  Object.assign(deps, { arrived, queued });
  await ask();
  await report(await leased(), fetched);
  expect([arrived.mock.calls.length, queued.mock.calls.length]).toEqual([1, 1]);
});

// #126: a challenge keeps its module file and a submission keeps none, so one commit is fetched once for each.
describe('a commit whose bundle is stored', () => {
  const taker = (keptFile: string | null, seen: FetchLease[]) =>
    queueSnapshotter({
      db: () => db,
      waitMs: 3_000,
      everyMs: 3_000,
      sleep: async () => {
        const res = await post('/v1/fetches', token);
        if (res.status !== 200) return;
        const lease = FetchLease.parse(await res.json());
        seen.push(lease);
        // What the node reads from the bundle it was given, or from the one it fetched.
        const bundleSha256 = lease.bundle?.sha256 ?? 'b'.repeat(64);
        await report(lease, { ...fetched, bundleSha256, keptFile });
      },
    });
  const snapshot = { commit: ref.commit, sha256: sha, bundleSha256: 'b'.repeat(64) };
  const storedBundle = (lease: FetchLease) => {
    expect(lease.bundle).toMatchObject({ sha256: 'b'.repeat(64), bytes: 10 });
    expect(new URL(lease.bundle!.url).pathname).toBe(`/b/snapshots/${'b'.repeat(64)}.bundle`);
  };

  it('#126: a submission on a challenge’s commit is given the stored bundle to read, not to upload again', async () => {
    const seen: FetchLease[] = [];
    expect(await taker('theorem', seen).take(ref, 'A.lean')).toEqual({
      snapshot,
      keptFile: 'theorem',
      lineCount: null,
      sources: null,
      submodule: null,
    });
    expect(seen[0].bundle, 'nothing stored yet').toBeUndefined();
    expect(await taker(null, seen).take(ref)).toEqual({
      snapshot,
      keptFile: null,
      lineCount: null,
      sources: null,
      submodule: null,
    });
    expect(seen).toHaveLength(2);
    storedBundle(seen[1]);
    expect((await db.select().from(fetches)).map((f) => f.status)).toEqual(['done', 'done']);
  });

  it('#126: a second challenge on one commit reads its own file from the stored bundle', async () => {
    const seen: FetchLease[] = [];
    expect(await taker('theorem a', seen).take(ref, 'A.lean')).toEqual({
      snapshot,
      keptFile: 'theorem a',
      lineCount: null,
      sources: null,
      submodule: null,
    });
    expect(await taker('theorem b', seen).take(ref, 'B.lean')).toEqual({
      snapshot,
      keptFile: 'theorem b',
      lineCount: null,
      sources: null,
      submodule: null,
    });
    expect(seen.map((l) => l.keepFile)).toEqual(['A.lean', 'B.lean']);
    storedBundle(seen[1]);
    // And each is answered with its own file from then on.
    expect((await taker(null, seen).take(ref, 'A.lean')).keptFile).toBe('theorem a');
    expect(seen).toHaveLength(2);
  });

  it('#126: is only one that was fetched: not of another commit, nor one that failed or is still being fetched', async () => {
    await ask({ commit: 'd'.repeat(40) });
    await report(await leased(), fetched);
    await ask({}, 'A.lean');
    await report(await leased(), { kind: 'refused', error: 'commit_not_found' });
    await ask({}, 'B.lean');
    expect((await leased()).bundle).toBeUndefined();
    await ask({}, 'C.lean');
    expect((await leased()).bundle).toBeUndefined();
  });

  it('#126: lets a node ask whether an upload is there, which the store may answer early with 412', async () => {
    await ask();
    const l = await leased();
    const res = await post(`/v1/fetches/${l.fetchId}/upload`, l.token, {
      leaseNo: 1,
      file: { sha256: sha, bytes: 10 },
    });
    const answer = await res.json();
    expect(new URL(answer.headUrl).pathname).toBe(new URL(answer.url).pathname);
    expect(new URL(answer.headUrl).searchParams.get('X-Amz-SignedHeaders')).toBe('host');
  });
});

describe('the order of fetches', () => {
  const a = '00000000-0000-4000-8000-00000000000a';
  const b = '00000000-0000-4000-8000-00000000000b';
  const repo = (n: string) => ({ repoUrl: `https://github.com/example/${n}` });
  const forRun = (n: string, account: string) => askForFetch(db, { ...ref, ...repo(n) }, '', account, now, true);
  const next = async () => (await leased()).repoUrl.split('/').at(-1);
  const busy = (account: string, minutes: number, run = true) =>
    db.insert(fetchUsage).values({ accountId: account, forRun: run, ms: minutes * 60_000, at: now });

  it('has what somebody waits for first, and then who kept nodes busy the least', async () => {
    await busy(a, 10);
    for (const n of ['a1', 'a2', 'a3']) await forRun(n, a);
    await forRun('b1', b);
    await ask(repo('asked'), '', a);
    expect([await next(), await next(), await next()]).toEqual(['asked', 'b1', 'a1']);
  });

  it('has nothing of an account whose day is used up, unless another wants it', async () => {
    await busy(a, 61);
    await forRun('a1', a);
    expect((await post('/v1/fetches', token)).status).toBe(204);
    await forRun('a1', b);
    expect(await next()).toBe('a1');
  });

  it('can’t be turned back by whoever is behind', async () => {
    await busy(a, 61, false);
    await ask(repo('x'), '', a);
    await ask(repo('x'), '', b);
    await ask(repo('x'), '', a);
    expect(await next()).toBe('x');
    // What a run wants too is still what somebody waits for.
    await ask(repo('y'), '', b);
    await forRun('y', a);
    expect(
      (
        await db
          .select()
          .from(fetches)
          .where(eq(fetches.repoUrl, repo('y').repoUrl))
      )[0],
    ).toMatchObject({
      forRun: false,
      accountId: b,
    });
  });

  it('leaves a fetch whose it is while that account’s day isn’t used up', async () => {
    await busy(a, 21, false);
    await busy(a, 61);
    await forRun('x', b);
    await ask(repo('x'), '', a);
    expect((await db.select().from(fetches))[0]).toMatchObject({ accountId: b, forRun: true, wanted: false });
    expect(await next()).toBe('x');
  });

  it('has what a run needs go first once somebody waits for it, and still counts it for the run', async () => {
    await forRun('x', a);
    await ask(repo('y'), '', b);
    await ask(repo('x'), '', b);
    expect((await db.select().from(fetches)).find((f) => f.repoUrl.endsWith('/x'))).toMatchObject({
      accountId: a,
      forRun: true,
      wanted: true,
    });
    expect(await next()).toBe('x');
  });

  it('has a run’s fetch wait a few minutes at most', async () => {
    await forRun('old', a);
    now = new Date(now.getTime() + 6 * 60_000);
    for (const n of ['1', '2', '3']) await ask(repo(n), '', b);
    expect(await next()).toBe('old');
  });

  it('says so when a day is used up, and the day ends however often one asks', async () => {
    await ask(repo('x'), '', a);
    await busy(a, 21, false);
    expect(await ask(repo('y'), '', a)).toEqual({ state: 'too_many' });
    expect(await ask(repo('x'), '', a)).toEqual({ state: 'too_many' });
    await db
      .update(fetches)
      .set({ status: 'failed', result: { error: 'snapshot_failed' }, endedAt: new Date(now.getTime() - 120_000) });
    expect(await ask(repo('x'), '', a)).toEqual({ state: 'too_many' });
    now = new Date(now.getTime() + 25 * 3_600_000);
    expect(await ask(repo('x'), '', a)).toEqual({ state: 'waiting' });
    expect((await leaseFetch(db, now))?.repoUrl).toBe(repo('x').repoUrl);
  });

  // "has a run’s fetch wait a few minutes at most" has three waiting and a run fetch already old; this one
  // has 25 waiting from five accounts and a node that keeps leasing, and checks when the run fetch comes.
  it('RP8-3: serves a run’s fetch once it is five minutes old, also behind many that somebody waits for', async () => {
    const start = now.getTime();
    await forRun('run', a);
    for (let n = 0; n < 25; n++) {
      const account = `00000000-0000-4000-8000-0000000001${String(n % 5).padStart(2, '0')}`;
      await ask(repo(`asked-${n}`), '', account);
    }
    const served: { repo: string; minutes: number }[] = [];
    for (let n = 0; n < 10 && !served.some((s) => s.repo === 'run'); n++) {
      const l = await leased();
      served.push({ repo: l.repoUrl.split('/').at(-1)!, minutes: (now.getTime() - start) / 60_000 });
      now = new Date(now.getTime() + 120_000);
      await report(l, fetched);
    }
    // Leases at 0, 2, 4, 6, … minutes: the first one at five minutes or later is the run's.
    expect(
      served.find((s) => s.minutes >= 5),
      'what the node leased first',
    ).toEqual({ repo: 'run', minutes: 6 });
    expect(
      served.filter((s) => s.repo === 'run'),
      'not before five minutes',
    ).toEqual([{ repo: 'run', minutes: 6 }]);
  });

  it('counts a lost node’s time too', async () => {
    await forRun('a1', a);
    await leased();
    await expireFetches(db, new Date(now.getTime() + FETCH_LEASE_MS + 1));
    expect((await db.select().from(fetches))[0].status).toBe('queued');
    expect(await db.select().from(fetchUsage)).toMatchObject([{ accountId: a, forRun: true, ms: FETCH_LEASE_MS }]);
  });
});
