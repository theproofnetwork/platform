/** A run that asks for repositories and builds them into archives, as its nodes see it. */
import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { archives, fetches, jobs, results, runs, staleObjects, steps, wallets } from '@/db/verify-schema';
import { FetchLease, Lease, Manifest, type StepReport } from '@/lib/contract';
import { archiveKey, archiveObject, cleanArchives } from '@/server/compute/archive';
import { expire, lease as leaseJob, planOf, settleFetches, settleHits, startRun } from '@/server/compute/queue';
import { handle, registerNode, type Deps } from '@/verify-worker/app';
import { closePool, db, resetDatabase } from './helpers';

const sha = (c: string) => c.repeat(64);
const small = { cpus: 1, memoryMb: 128, diskMb: 16 };
const step = (name: string, group: string, inputs: string[], more: object) => ({
  name,
  group,
  image: `x/y@sha256:${sha('a')}`,
  command: ['run'],
  inputs,
  limits: { pids: 8 },
  ...more,
});
const json = (name: string) => ({ name, maxBytes: 10_000, json: true });
const manifest = Manifest.parse({
  version: 1,
  name: 'x',
  groups: Object.fromEntries(['a', 'b', 'c', 'd'].map((g) => [g, { min: small, default: small }])),
  entrypoints: {
    verify: {
      inputs: ['submission'],
      fetches: [{ name: 'src', list: 'ask.wanted', max: 3 }],
      evidence: ['ask.wanted'],
      steps: [
        step('ask', 'a', ['job.submission'], { outputs: [json('wanted')] }),
        step('plan', 'b', ['src.lock', 'src.bundle'], { outputs: [json('items')] }),
        step('dep', 'c', [], {
          outputs: [{ name: 'lib', maxBytes: 1000, grows: true }],
          forEach: { list: 'plan.items', max: 4, sources: 'src' },
        }),
        step('judge', 'd', ['dep.lib'], { check: true }),
      ],
    },
  },
});

let now: Date;
let deps: Deps;
let token: string;
let fetchToken: string;

/** The store has everything, ten bytes each. */
const stored = (async () => new Response(null, { headers: { 'content-length': '10' } })) as unknown as typeof fetch;

beforeEach(async () => {
  about = null;
  await resetDatabase();
  now = new Date();
  const store = { endpoint: 'https://acct.r2.example', bucket: 'b', accessKeyId: 'AK', secretAccessKey: 'SK' };
  deps = { db, secret: 's'.repeat(40), store, now: () => now, send: stored };
  const capacity = { cpus: 2, memoryMb: 7000, diskMb: 20_000 };
  token = await registerNode(db, 'compute', new Date(now.getTime() + 1e8), capacity);
  fetchToken = await registerNode(db, 'fetch', new Date(now.getTime() + 1e8), capacity, 'fetch');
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
/** Each is about something else, unless it is said. */
let about: object | null = null;
const begin = () =>
  startRun(
    db,
    {
      accountId: randomUUID(),
      subject: randomUUID(),
      entrypoint: 'verify',
      payload: {
        manifest,
        params: { ...(about ?? { n: randomUUID() }) },
        inputs: { submission: { key: 'k', sha256: sha('1') } },
        resources: {},
      },
    },
    now,
  );
const lease = async () => {
  const res = await post('/v1/lease', token);
  return res.status === 204 ? null : Lease.parse(await res.json());
};
const tell = async (l: Lease, over: Partial<StepReport> & { outputs?: StepReport['outputs'] }) => {
  const r = { step: l.steps[0].name, end: { kind: 'exited', code: 0 }, outputs: [], ...over };
  return (await post(`/v1/jobs/${l.jobId}/report`, l.token, { leaseNo: l.leaseNo, report: { steps: [r] } })).status;
};
const out = (name: string, c: string, more: object = {}) => ({ name, sha256: sha(c), bytes: 5, ...more });
const source = (name: string, c = '0') => ({ name, url: `https://github.com/x/${name}`, commit: c.repeat(40) });
const fetchOne = async (report: object) => {
  const l = FetchLease.parse(await (await post('/v1/fetches', fetchToken)).json());
  return post(`/v1/fetches/${l.fetchId}/report`, l.token, { leaseNo: l.leaseNo, report });
};
const fetched = (tree: string, bundle: string) => ({
  kind: 'fetched',
  sha256: sha(tree),
  bundleSha256: sha(bundle),
  bytes: 10,
  keptFile: null,
});
const result = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0].result;

/** Up to the leases of the fan-out, of one run for each list. */
async function upToArchives(...lists: object[][]) {
  for (let i = 0; i < lists.length; i++) await begin();
  for (let i = 0; i < lists.length; i++) {
    await tell((await lease())!, { outputs: [out('wanted', '2', { value: [source('a'), source('b')] })] });
  }
  const open = await db.select().from(fetches).where(eq(fetches.status, 'queued'));
  for (const f of open) await fetchOne(fetched(f.repoUrl.endsWith('a') ? '4' : '5', 'e'));
  const plans = [];
  for (let i = 0; i < lists.length; i++) plans.push((await lease())!);
  for (const [i, value] of lists.entries())
    await tell(plans[i], { outputs: [out('items', '3', { value: value as never })] });
  return (await db.select().from(runs).orderBy(desc(runs.createdAt)))[0];
}

describe('a run that asks for repositories', () => {
  it('waits for them, and reads them with their lock', async () => {
    await begin();
    const ask = (await lease())!;
    expect(ask.keep).toEqual(['ask.wanted']);
    await tell(ask, { outputs: [out('wanted', '2', { value: [source('a'), source('b')] })] });
    expect(await lease()).toBeNull();
    await fetchOne(fetched('4', 'e'));
    expect(await lease()).toBeNull();
    await fetchOne(fetched('5', 'f'));
    const plan = (await lease())!;
    expect(plan.inputs['src.lock']).toEqual({
      value: [
        { ...source('a'), sha256: sha('4'), bundleSha256: sha('e') },
        { ...source('b'), sha256: sha('5'), bundleSha256: sha('f') },
      ],
    });
    expect(plan.inputs['src-1.bundle']).toMatchObject({ sha256: sha('f'), tree: false });
    expect(JSON.stringify(plan.inputs['src-1.bundle'])).toContain(`/snapshots/${sha('f')}.bundle`);
  });

  it('goes on at once when all of them are there already', async () => {
    await upToArchives([]);
    await tell((await lease())!, { verdict: { status: 'accept', reason: 'ok', message: '' } });
    await begin();
    await tell((await lease())!, { outputs: [out('wanted', '2', { value: [source('a')] })] });
    expect((await lease())!.steps[0].name).toBe('plan');
    expect(await db.select().from(fetches)).toHaveLength(2);
  });

  it('asks for evidence to be kept apart from what is thrown away', async () => {
    await begin();
    const l = (await lease())!;
    const files = [{ kind: 'output', ref: 'ask.wanted', sha256: sha('2'), bytes: 5 }];
    const { uploads } = await (await post(`/v1/jobs/${l.jobId}/uploads`, l.token, { leaseNo: 1, files })).json();
    expect(uploads[0].url).toContain(`/evidence/runs/`);
  });

  it.each<[string, unknown, string]>([
    ['no list', 'x', 'invalid_list'],
    ['a name twice', [source('a'), source('a')], 'invalid_list'],
    ['another protocol', [{ ...source('a'), url: 'file:///etc' }], 'invalid_list'],
    ['a branch', [{ ...source('a'), commit: 'main' }], 'invalid_list'],
    ['an address', [{ ...source('a'), url: 'https://127.0.0.1/x' }], 'invalid_list'],
    ['a number as an address', [{ ...source('a'), url: 'https://2130706433/x' }], 'invalid_list'],
    ['a local name', [{ ...source('a'), url: 'https://localhost/x' }], 'invalid_list'],
    ['too many', ['a', 'b', 'c', 'd'].map((n) => source(n)), 'too_many_items'],
  ])('couldn’t finish with %s, and asks for nothing', async (_, value, reason) => {
    const run = await begin();
    await tell((await lease())!, { outputs: [out('wanted', '2', { value: value as never })] });
    expect(await result(run.id)).toMatchObject({ verdict: 'couldnt_finish', reason });
    expect(await db.select().from(fetches)).toEqual([]);
  });

  it('couldn’t finish when one can’t be copied', async () => {
    const run = await begin();
    await tell((await lease())!, { outputs: [out('wanted', '2', { value: [source('a'), source('b')] })] });
    await fetchOne({ kind: 'refused', error: 'repository_unreachable' });
    expect(await result(run.id)).toMatchObject({ verdict: 'couldnt_finish', reason: 'repository_unreachable' });
    // What comes later changes nothing.
    await fetchOne(fetched('5', 'f'));
    expect(await settleFetches(db, now)).toBe(0);
  });
});

describe('a run that makes no sense', () => {
  it('holds up no other', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = await begin();
    await db.insert(steps).values({ runId: bad.id, name: 'ghost' });
    await tell((await lease())!, { end: { kind: 'exited', code: 1 } });
    await begin();
    await tell((await lease())!, { outputs: [out('wanted', '2', { value: [source('a')] })] });
    await db.update(runs).set({ status: 'running' }).where(eq(runs.id, bad.id));
    await fetchOne(fetched('4', 'e'));
    expect((await lease())?.steps[0].name).toBe('plan');
  });
});

describe('an archive', () => {
  it('is made once, grows, and isn’t built again when it has everything', async () => {
    const items = [{ source: 0, wants: ['m.olean'] }];
    const run = await upToArchives(items);
    const first = (await lease())!;
    expect(first.steps[0]).toMatchObject({
      archive: null,
      inputs: [{ from: 'src-0.bundle', as: 'source.bundle' }],
      item: { wants: ['m.olean'] },
    });
    const files = [{ kind: 'output', ref: 'dep-0.lib', sha256: sha('7'), bytes: 5 }];
    const { uploads } = await (
      await post(`/v1/jobs/${first.jobId}/uploads`, first.token, { leaseNo: 1, files })
    ).json();
    const path = new URL(uploads[0].url).pathname;
    expect(path).toMatch(new RegExp(`^/b/cache/[0-9a-f]{64}/${sha('7')}\\.tar\\.zst$`));
    await tell(first, { outputs: [out('lib', '7', { has: ['m.olean'] })] });
    const judge = (await lease())!;
    const input = judge.inputs['dep-0.lib'];
    expect(input).toMatchObject({ sha256: sha('7'), tree: true });
    expect('url' in input && new URL(input.url).pathname).toBe(path);
    await tell(judge, { verdict: { status: 'accept', reason: 'ok', message: '' } });
    expect(await result(run.id)).toMatchObject({ verdict: 'passed' });

    // No node is asked then, and nobody pays for it: it is done as soon as it is queued (#274).
    now = new Date(now.getTime() + 1000);
    const again = await upToArchives(items);
    const [dep] = await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.runId, again.id), eq(jobs.group, 'c-0')));
    expect(dep).toMatchObject({ status: 'done', nodeId: null, chargedFreeMicro: 0n });
    const same = (await lease())!;
    expect(same.steps[0].name).toBe('judge');
    const reused = same.inputs['dep-0.lib'];
    expect('url' in reused && new URL(reused.url).pathname).toBe(path);
    await tell(same, { verdict: { status: 'accept', reason: 'ok', message: '' } });
    expect(await result(again.id)).toMatchObject({ verdict: 'passed' });
    now = new Date(now.getTime() + 1000);

    await upToArchives([{ source: 0, wants: ['m.olean', 'n.olean'] }]);
    const more = (await lease())!;
    expect(more.steps[0].archive).toMatchObject({ sha256: sha('7'), complete: false });
    await tell(more, { outputs: [out('lib', '8', { has: ['m.olean', 'n.olean'] })] });
    expect((await db.select().from(archives))[0]).toMatchObject({ sha256: sha('8'), has: ['m.olean', 'n.olean'] });
  });

  it('is added to by one job at a time, and a job without it goes first', async () => {
    const items = [{ source: 0 }];
    await upToArchives(items, items, [{ source: 1 }]);
    const [one, two] = [(await lease())!, (await lease())!];
    expect(one.steps[0].inputs[0].from).toBe('src-0.bundle');
    expect(two.steps[0].inputs[0].from).toBe('src-1.bundle');
    expect(await lease()).toBeNull();
    await tell(one, { outputs: [out('lib', '7', { has: [] })] });
    const rest = [(await lease())!, (await lease())!].map((l) => l.steps[0]);
    expect(rest.find((s) => s.name === 'dep-0')?.archive).toMatchObject({ sha256: sha('7') });
  });

  it.each([
    ['right after the report', false],
    ['by the minute’s sweep, when that was lost', true],
  ])(
    'that another run made whole while a job waited for it ends that job without a node, %s (#274)',
    async (_, lost) => {
      about = { x: 1 };
      const items = [{ source: 0, wants: ['m'] }];
      const later = await upToArchives(items, items);
      const first = (await lease())!;
      expect(first.steps[0].name).toBe('dep-0');
      // The other one waits for the archive.
      expect(await lease()).toBeNull();
      expect(await settleHits(db, { now })).toBe(0);
      let after: ((db: typeof deps.db) => Promise<unknown>) | null = null;
      if (lost) deps.later = (work) => void (after = work);
      await tell(first, { outputs: [out('lib', '7', { has: ['m'] })] });
      expect(after !== null).toBe(lost);
      expect(await settleHits(db, { now })).toBe(lost ? 1 : 0);
      const [dep] = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.runId, later.id), eq(jobs.group, 'c-0')));
      expect(dep).toMatchObject({ status: 'done', nodeId: null, chargedFreeMicro: 0n, chargedPaidMicro: 0n });
      // Both go on to their checks, which always need a node.
      const checks = [(await lease())!, (await lease())!].map((l) => l.steps[0].name);
      expect(checks).toEqual(['judge', 'judge']);
      expect(await settleHits(db, { now })).toBe(0);
    },
  );

  it('that a lease finds whole ends the job, and the lease answers in time (#274)', async () => {
    about = { x: 1 };
    const items = [{ source: 0, wants: ['m'] }];
    const later = await upToArchives(items, items);
    const first = (await lease())!;
    // Neither after the report nor by the sweep.
    deps.later = () => {};
    await tell(first, { outputs: [out('lib', '7', { has: ['m'] })] });
    // Out of time after the first job it ended: nothing now, but that job stays done.
    expect(await leaseJob(db, 'compute', { now, budgetMs: 0 })).toBeNull();
    const [dep] = await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.runId, later.id), eq(jobs.group, 'c-0')));
    expect(dep).toMatchObject({ status: 'done', nodeId: null });
    expect((await lease())!.steps[0].name).toBe('judge');
  });

  it('isn’t replaced by a job that started from an older one', async () => {
    await upToArchives([{ source: 0 }]);
    const slow = (await lease())!;
    const [{ archiveKey }] = await db.select().from(jobs).where(eq(jobs.id, slow.jobId));
    await db.insert(archives).values({ key: archiveKey!, sha256: sha('9'), bytes: 1n, has: [], usedAt: now });
    await tell(slow, { outputs: [out('lib', '7', { has: ['x'] })] });
    expect((await db.select().from(archives))[0]).toMatchObject({ sha256: sha('9'), has: [] });
    // This run reads what it made itself.
    expect((await lease())!.inputs['dep-0.lib']).toMatchObject({ sha256: sha('7') });
  });

  it('is free again when its node is lost', async () => {
    await upToArchives([{ source: 0 }]);
    await lease();
    now = new Date(now.getTime() + 200_000);
    await expire(db, { now });
    now = new Date(now.getTime() + 3_600_000);
    expect((await lease())?.steps[0].name).toBe('dep-0');
  });

  it('that is replaced stays until runs that use it are over, and then goes', async () => {
    await upToArchives([{ source: 0, wants: ['m'] }]);
    await tell((await lease())!, { outputs: [out('lib', '7', { has: [] })] });
    await tell((await lease())!, { verdict: { status: 'accept', reason: 'ok', message: '' } });
    await upToArchives([{ source: 0, wants: ['m'] }]);
    await tell((await lease())!, { outputs: [out('lib', '8', { has: ['m'] })] });
    const gone: string[] = [];
    const clean = (days: number, maxBytes?: bigint) => {
      const at = new Date(now.getTime() + days * 86_400_000);
      return cleanArchives(db, async (o) => void gone.push(o), { now: at, maxBytes });
    };
    expect(await clean(1)).toBe(0);
    expect(await clean(3)).toBe(1);
    expect(gone[0]).toMatch(new RegExp(`^cache/[0-9a-f]{64}/${sha('7')}\\.tar\\.zst$`));
    expect(await clean(4)).toBe(0);
    // The current one goes when space is short and nobody uses it.
    expect(await clean(0, 0n)).toBe(0);
    expect(await db.select().from(archives)).toHaveLength(1);
    await clean(1, 0n);
    expect(await db.select().from(archives)).toEqual([]);
    expect(await clean(4)).toBe(1);
    expect(gone[1]).toContain(sha('8'));
  });

  it('that is on its way out and made again stays', async () => {
    await upToArchives([{ source: 0 }]);
    const l = (await lease())!;
    const [{ archiveKey }] = await db.select().from(jobs).where(eq(jobs.id, l.jobId));
    await db.insert(staleObjects).values({ key: archiveObject(archiveKey!, sha('7')), deleteAfter: now });
    await tell(l, { outputs: [out('lib', '7', { has: [] })] });
    expect(await db.select().from(staleObjects)).toEqual([]);
  });

  it('is kept half way, and the job goes on from there', async () => {
    const run = await upToArchives([{ source: 0, wants: ['m', 'n'] }]);
    const half = { kind: 'exited', code: 75 } as const;
    const first = (await lease())!;
    await tell(first, { end: half, outputs: [out('lib', '7', { has: ['m'] })] });
    const second = (await lease())!;
    expect(second).toMatchObject({ jobId: first.jobId, leaseNo: 2 });
    expect(second.steps[0].archive).toMatchObject({ sha256: sha('7'), complete: false });
    await tell(second, { outputs: [out('lib', '8', { has: ['m', 'n'] })] });
    expect((await lease())!.inputs['dep-0.lib']).toMatchObject({ sha256: sha('8') });
    expect((await db.select().from(jobs).where(eq(jobs.id, first.jobId)))[0].failures).toBe(0);
    expect(await result(run.id)).toBeNull();
  });

  it('may store only so much half way', async () => {
    const run = await upToArchives([{ source: 0, wants: ['m', 'n', 'o'] }]);
    const half = { kind: 'exited', code: 75 } as const;
    await tell((await lease())!, { end: half, outputs: [out('lib', '7', { has: ['m'], bytes: 900 })] });
    expect((await db.select().from(jobs).where(eq(jobs.group, 'c-0')))[0].halfBytes).toBe(900n);
    await db.update(jobs).set({ halfBytes: 60_000_000_000n }).where(eq(jobs.group, 'c-0'));
    await tell((await lease())!, { end: half, outputs: [out('lib', '8', { has: ['m', 'n'], bytes: 900 })] });
    expect(await result(run.id)).toMatchObject({ verdict: 'couldnt_finish' });
  });

  it('lets others go first each time it stops half way', async () => {
    await upToArchives([{ source: 0, wants: ['m', 'n'] }], [{ source: 1 }]);
    const half = (await lease())!;
    await tell(half, { end: { kind: 'exited', code: 75 }, outputs: [out('lib', '7', { has: ['m'] })] });
    expect((await lease())!.steps[0].inputs[0].from).toBe('src-1.bundle');
  });

  it('that didn’t grow isn’t half of anything', async () => {
    const run = await upToArchives([{ source: 0, wants: ['m', 'n'] }]);
    const half = { kind: 'exited', code: 75 } as const;
    await tell((await lease())!, { end: half, outputs: [out('lib', '7', { has: ['m'] })] });
    await tell((await lease())!, { end: half, outputs: [out('lib', '7', { has: ['m'] })] });
    expect(await result(run.id)).toMatchObject({ verdict: 'couldnt_finish' });
  });

  it('must be reported as one', async () => {
    await upToArchives([{ source: 0 }]);
    const l = (await lease())!;
    await tell(l, { outputs: [out('lib', '7')] });
    expect(await db.select().from(archives)).toEqual([]);
    expect((await db.select().from(jobs).where(eq(jobs.id, l.jobId)))[0]).toMatchObject({
      status: 'queued',
      failures: 1,
    });
  });
});

describe('what an earlier run made', () => {
  const days = (n: number) => new Date(now.getTime() + n * 86_400_000);
  const items = [{ source: 0, wants: ['m'] }];
  const accept = { verdict: { status: 'accept', reason: 'ok', message: '' } } as const;

  /** A second run, up to where it would plan. */
  async function askedAgain() {
    await begin();
    await tell((await lease())!, { outputs: [out('wanted', '2', { value: [source('a'), source('b')] })] });
  }

  it('is taken instead of making it again', async () => {
    about = { x: 1 };
    const first = await upToArchives(items);
    await tell((await lease())!, { outputs: [out('lib', '7', { has: ['m'] })] });
    await tell((await lease())!, accept);
    expect(await result(first.id)).toMatchObject({ verdict: 'passed' });
    await askedAgain();
    // The plan is known, and the archive is whole. The check is always leased.
    expect((await lease())!.steps[0].name).toBe('judge');
  });

  it('isn’t taken for a run that is about something else', async () => {
    about = { x: 1 };
    await upToArchives(items);
    about = { x: 2 };
    await tell((await lease())!, { outputs: [out('lib', '7', { has: ['m'] })] });
    await tell((await lease())!, accept);
    await askedAgain();
    expect((await lease())!.steps[0].name).toBe('plan');
  });

  it('isn’t taken after a run that didn’t pass with it', async () => {
    about = { x: 1 };
    const run = await upToArchives(items);
    expect(await db.select().from(results)).toHaveLength(1);
    await tell((await lease())!, { outputs: [out('lib', '7', { has: ['m'] })] });
    await tell((await lease())!, { verdict: { status: 'decline', reason: 'x', message: '' } });
    expect(await result(run.id)).toMatchObject({ verdict: 'couldnt_finish' });
    expect(await db.select().from(results)).toEqual([]);
  });

  it('isn’t taken when it failed', async () => {
    about = { x: 1 };
    await begin();
    await tell((await lease())!, { outputs: [out('wanted', '2', { value: [source('a')] })] });
    await fetchOne(fetched('4', 'e'));
    await tell((await lease())!, { end: { kind: 'exited', code: 3 } });
    await begin();
    await tell((await lease())!, { outputs: [out('wanted', '2', { value: [source('a')] })] });
    expect((await lease())!.steps[0].name).toBe('plan');
  });

  it.each([
    ['a day after it was last used', 1.1, 0],
    ['two days after it was made, though it is used', 2.1, 2],
  ])('is gone %s', async (_, after, usedAfter) => {
    about = { x: 1 };
    await upToArchives(items);
    await db.update(results).set({ usedAt: days(usedAfter) });
    const at = days(after);
    await cleanArchives(db, async () => {}, { now: at });
    expect(await db.select().from(results)).toEqual([]);
  });

  it('stays for a day', async () => {
    about = { x: 1 };
    await upToArchives(items);
    await cleanArchives(db, async () => {}, { now: days(0.9) });
    expect(await db.select().from(results)).toHaveLength(1);
  });
});

describe('a step that is out of quota', () => {
  const end = { kind: 'limit', limit: 'quota' } as const;

  it('has its archive kept, and a later run goes on from there', async () => {
    const run = await upToArchives([{ source: 0, wants: ['m', 'n'] }]);
    await tell((await lease())!, { end, outputs: [out('lib', '7', { has: ['m'] })] });
    expect(await result(run.id)).toEqual({ outcome: 'quota_exhausted' });
    await upToArchives([{ source: 0, wants: ['m', 'n'] }]);
    expect((await lease())!.steps[0].archive).toMatchObject({ sha256: sha('7'), complete: false });
  });

  it('ends its run also when it saved nothing', async () => {
    const run = await upToArchives([{ source: 0 }]);
    await tell((await lease())!, { end });
    expect(await result(run.id)).toEqual({ outcome: 'quota_exhausted' });
    expect(await db.select().from(archives)).toEqual([]);
  });

  it('has what it saved kept for a day, unless it was complete before', async () => {
    const days = (n: number) => new Date(now.getTime() + n * 86_400_000);
    await upToArchives([{ source: 0, wants: ['m'] }], [{ source: 1, wants: ['m', 'n'] }]);
    const [whole, half] = [(await lease())!, (await lease())!];
    await tell(whole, { outputs: [out('lib', '7', { has: ['m'] })] });
    await tell(half, { end, outputs: [out('lib', '8', { has: ['m'] })] });
    await cleanArchives(db, async () => {}, { now: days(0.9) });
    expect(await db.select().from(archives)).toHaveLength(2);
    await cleanArchives(db, async () => {}, { now: days(1.1) });
    expect((await db.select().from(archives)).map((a) => a.sha256)).toEqual([sha('7')]);
  });

  it('has what it saved kept like any other once somebody needs no more than that', async () => {
    await upToArchives([{ source: 0, wants: ['m', 'n'] }]);
    await tell((await lease())!, { end, outputs: [out('lib', '7', { has: ['m'] })] });
    expect((await db.select().from(archives))[0].complete).toBe(false);
    now = new Date(now.getTime() + 1000);
    await upToArchives([{ source: 0, wants: ['m'] }]);
    expect((await lease())!.steps[0].name).toBe('judge');
    expect((await db.select().from(archives))[0].complete).toBe(true);
  });

  it('is told how long its account can pay', async () => {
    await upToArchives([{ source: 0 }]);
    const l = (await lease())!;
    const beat = async () =>
      (await (await post(`/v1/jobs/${l.jobId}/heartbeat`, l.token, { leaseNo: 1 })).json()) as {
        paidForMs: number;
        affordableMs: number;
      };
    const [{ accountId, pricePerHourMicro }] = await db.select().from(jobs).where(eq(jobs.id, l.jobId));
    await db.update(wallets).set({ freeMicro: pricePerHourMicro, freeAt: now }).where(eq(wallets.accountId, accountId));
    const { paidForMs, affordableMs } = await beat();
    expect(affordableMs).toBeGreaterThanOrEqual(3_600_000 + paidForMs - 1000);
    expect(affordableMs).toBeLessThanOrEqual(3_600_000 + paidForMs);
    await db.update(wallets).set({ freeMicro: 0n, freeAt: now }).where(eq(wallets.accountId, accountId));
    expect((await beat()).affordableMs).toBe(paidForMs);
  });
});

describe('an archive without a fan-out', () => {
  const own = Manifest.parse({
    ...manifest,
    entrypoints: {
      verify: {
        inputs: ['submission'],
        steps: [
          step('compile', 'a', ['job.submission'], {
            outputs: [{ name: 'built', maxBytes: 1000, grows: true }],
            rejectOnFailure: 'build_failed',
          }),
          step('export', 'a', ['compile.built'], { outputs: [{ name: 'o', maxBytes: 100 }] }),
          step('judge', 'b', ['export.o'], { check: true }),
        ],
      },
    },
  });
  const start = (params: object, input: object) =>
    startRun(
      db,
      {
        accountId: randomUUID(),
        subject: randomUUID(),
        entrypoint: 'verify',
        payload: {
          manifest: own,
          params: { ...params },
          inputs: { submission: { key: 'k', sha256: sha('1'), ...input } },
          resources: {},
        },
      },
      now,
    );
  const keyOf = async (runId: string) => (await db.select().from(jobs).where(eq(jobs.runId, runId)))[0].archiveKey;

  it('belongs to what the run is about and to what its repository contains', async () => {
    const one = await keyOf((await start({ a: 1 }, { tree: sha('4') })).id);
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    // Another copy of the same commit.
    expect(await keyOf((await start({ a: 1 }, { tree: sha('4'), sha256: sha('9') })).id)).toBe(one);
    expect(await keyOf((await start({ a: 2 }, { tree: sha('4') })).id)).not.toBe(one);
    expect(await keyOf((await start({ a: 1 }, { tree: sha('5') })).id)).not.toBe(one);
  });

  it('belongs to the size of the disk, if that isn’t the standard', async () => {
    const run = await start({ a: 1 }, {});
    const large = {
      ...run,
      payload: { ...run.payload, resources: { ...run.payload.resources, a: { ...small, diskMb: 17 } } },
    };
    const key = (r: typeof run) => archiveKey(r, planOf(r, []), planOf(r, []).steps[0], []);
    expect(key(run)).toBe(await keyOf(run.id));
    expect(key(large)).not.toBe(key(run));
  });

  it('is kept when its step stops half way, and that doesn’t reject', async () => {
    const run = await start({ a: 1 }, {});
    await tell((await lease())!, { end: { kind: 'exited', code: 75 }, outputs: [out('built', '7', { has: [] })] });
    const l = (await lease())!;
    expect(l.steps.map((s) => s.name)).toEqual(['compile', 'export']);
    expect(l.steps[0].archive).toMatchObject({ sha256: sha('7'), complete: false });
    // Without any progress it ends, but not as a rejection.
    await tell(l, { end: { kind: 'exited', code: 75 }, outputs: [out('built', '7', { has: [] })] });
    expect(await result(run.id)).toMatchObject({ verdict: 'couldnt_finish' });
  });

  it('is kept for a short time only, also when it is whole', async () => {
    await start({ a: 1 }, {});
    const l = (await lease())!;
    const ok = { kind: 'exited', code: 0 };
    const reports = [
      { step: 'compile', end: ok, outputs: [out('built', '7', { has: [] })] },
      { step: 'export', end: ok, outputs: [out('o', '8')] },
    ];
    await post(`/v1/jobs/${l.jobId}/report`, l.token, { leaseNo: 1, report: { steps: reports } });
    expect(await db.select().from(archives)).toHaveLength(1);
    await cleanArchives(db, async () => {}, { now: new Date(now.getTime() + 1.1 * 86_400_000) });
    expect(await db.select().from(archives)).toEqual([]);
  });

  it('must be of the first step of its group', () => {
    const steps = own.entrypoints.verify.steps;
    const wrong = {
      ...own,
      entrypoints: {
        verify: { inputs: ['submission'], steps: [{ ...steps[2], name: 'first', group: 'a', inputs: [] }, ...steps] },
      },
    };
    expect(Manifest.safeParse(wrong).success).toBe(false);
  });
});

it('a reused result is read from where it was made', async () => {
  const two = Manifest.parse({
    ...manifest,
    entrypoints: {
      verify: {
        inputs: ['submission'],
        steps: [
          step('make', 'a', ['job.submission'], { outputs: [{ name: 'o', maxBytes: 100 }] }),
          step('judge', 'b', ['make.o'], { check: true }),
        ],
      },
    },
  });
  const start = () =>
    startRun(
      db,
      {
        accountId: randomUUID(),
        subject: randomUUID(),
        entrypoint: 'verify',
        payload: { manifest: two, params: {}, inputs: { submission: { key: 'k', sha256: sha('1') } }, resources: {} },
      },
      now,
    );
  const first = await start();
  await tell((await lease())!, { outputs: [out('o', '7')], log: { sha256: sha('a'), bytes: 3 } });
  const accept = { verdict: { status: 'accept', reason: 'ok', message: '' } } as const;
  await tell((await lease())!, accept);
  const second = await start();
  const judge = (await lease())!;
  const input = judge.inputs['make.o'];
  expect(judge.steps[0].name).toBe('judge');
  expect('url' in input && new URL(input.url).pathname).toBe(`/b/work/${first.id}/make.o.${sha('7')}`);
  await tell(judge, accept);
  expect(await result(second.id)).toMatchObject({ verdict: 'passed' });
  const [made] = await db
    .select()
    .from(steps)
    .where(and(eq(steps.runId, second.id), eq(steps.name, 'make')));
  expect(made.report?.log).toBeUndefined();
  // It cost nothing, and nobody ran it.
  const [job] = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.runId, second.id), eq(jobs.group, 'a')));
  expect(job).toMatchObject({ status: 'done', nodeId: null, chargedFreeMicro: 0n });
});
