/** A new version of a verifier that starts from an earlier one's archives, read-only (issue #41). */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges, verifiers } from '@/db/schema';
import { archives, jobs, runs, staleObjects, type RunPayload } from '@/db/verify-schema';
import { Lease, Manifest, type StepReport } from '@/lib/contract';
import { archiveKey, archiveObject, cleanArchives, reusedArchives } from '@/server/compute/archive';
import { requireChecked } from '@/server/compute/challenge';
import { planOf, reportsOf, startRun } from '@/server/compute/queue';
import { handle, registerNode, type Deps } from '@/verify-worker/app';
import { standIn } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import { closePool, db, imagesCopied, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

const sha = (c: string) => c.repeat(64);
const small = { cpus: 1, memoryMb: 128, diskMb: 16 };

/** A verifier like the Lean one: a plan, an archive for each item, and a check that reads it. */
const release = (digest: string) =>
  Manifest.parse({
    version: 1,
    name: 'x',
    groups: Object.fromEntries(['p', 'a', 'b'].map((g) => [g, { min: small, default: small }])),
    entrypoints: {
      verify: {
        inputs: ['submission'],
        steps: [
          ['plan', 'p', ['job.submission'], { outputs: [{ name: 'items', maxBytes: 10_000, json: true }] }],
          [
            'deps',
            'a',
            [],
            { outputs: [{ name: 'lib', maxBytes: 1000, grows: true }], forEach: { list: 'plan.items', max: 4 } },
          ],
          ['judge', 'b', ['deps.lib'], { check: true }],
        ].map(([name, group, inputs, more]) => ({
          name,
          group,
          image: `x/y@sha256:${sha(digest)}`,
          command: ['run'],
          inputs,
          limits: { pids: 8 },
          ...(more as object),
        })),
      },
    },
  });
const v1 = release('a');
const v2 = release('b');
const reuses = { verifierId: randomUUID(), manifest: v1 };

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
  token = await registerNode(db, 'compute', new Date(now.getTime() + 1e8), { cpus: 2, memoryMb: 7000, diskMb: 20_000 });
}, 60_000);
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
const lease = async () => {
  const res = await post('/v1/lease', token);
  return res.status === 204 ? null : Lease.parse(await res.json());
};
const tell = async (l: Lease, over: Partial<StepReport> = {}) => {
  const r = { step: l.steps[0].name, end: { kind: 'exited', code: 0 }, outputs: [], ...over };
  const res = await post(`/v1/jobs/${l.jobId}/report`, l.token, { leaseNo: l.leaseNo, report: { steps: [r] } });
  expect(res.status).toBe(200);
};
const lib = (c: string, has: string[]) => ({ outputs: [{ name: 'lib', sha256: sha(c), bytes: 5, has }] });
const accept = { verdict: { status: 'accept', reason: 'ok', message: '' } } as const;
const pathOf = (url: string) => new URL(url).pathname;

/** A run of a release, planned up to its archive's job. `key`: the item's, which is part of the archive's key. */
async function upToDeps(manifest: Manifest, link?: RunPayload['reuses'], wants = ['m'], key: string | null = null) {
  const payload = {
    manifest,
    params: { x: 1 },
    inputs: { submission: { key: 'k', sha256: randomUUID().replaceAll('-', '').padEnd(64, '0') } },
    resources: {},
  };
  const run = await startRun(
    db,
    { accountId: randomUUID(), subject: randomUUID(), entrypoint: 'verify', payload: { ...payload, reuses: link } },
    now,
  );
  const plan = (await lease())!;
  await tell(plan, { outputs: [{ name: 'items', sha256: sha('2'), bytes: 5, value: [{ wants, key }] }] });
  return { run, job: await jobOf(run.id, 'a-0') };
}
const jobOf = async (runId: string, group: string) =>
  (await db.select().from(jobs).where(eq(jobs.runId, runId))).find((j) => j.group === group)!;
const archiveAt = async (key: string) => (await db.select().from(archives).where(eq(archives.key, key)))[0];

/** The earlier release's archive for the item, as one of its runs made it. Returns its key. */
async function earlier(c = '7', has = ['m'], key: string | null = null): Promise<string> {
  const { run } = await upToDeps(v1, undefined, has, key);
  const job = (await lease())!;
  expect(job.steps[0].name).toBe('deps-0');
  await tell(job, lib(c, has));
  await tell((await lease())!, accept);
  return (await jobOf(run.id, 'a-0')).archiveKey!;
}

describe('F-41-AC1: an admin registers a verifier that reuses an earlier one’s archives', () => {
  const body = (slug: string, commit: string, more: object = {}) => ({
    name: slug,
    slug,
    locator: {
      git: { repoUrl: 'https://github.com/theproofnetwork/lean-verifier', commit: commit.repeat(40), sha256: sha('f') },
      folder: 'lean-v2',
      image: `ghcr.io/theproofnetwork/lean-verifier@sha256:${sha('d')}`,
    },
    manifest: standIn,
    ...more,
  });

  it('and only an admin', async () => {
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const first = await api('POST', '/verifiers', { token: admin.token, body: body('lean-v2-9', '1') });
    expect(first.body).toMatchObject({ reusesArchivesOf: null });

    const next = body('lean-v2-10', '2', { reusesArchivesOf: first.body.id });
    const made = await api('POST', '/verifiers', { token: admin.token, body: next });
    expect(made.status).toBe(201);
    expect(made.body.reusesArchivesOf).toBe(first.body.id);
    expect((await api('GET', '/verifiers/lean-v2-10')).body.reusesArchivesOf).toBe(first.body.id);
    const [row] = await db.select().from(verifiers).where(eq(verifiers.id, made.body.id));
    expect(row.reusesArchivesOf).toBe(first.body.id);

    // Not a verifier that isn't there.
    const nowhere = body('lean-v2-11', '3', { reusesArchivesOf: randomUUID() });
    expect((await api('POST', '/verifiers', { token: admin.token, body: nowhere })).status).toBe(400);

    // Anyone else who may register verifiers may not choose whose archives they reuse.
    const before = process.env.VERIFIER_AUTHORS;
    process.env.VERIFIER_AUTHORS = 'everyone';
    try {
      const author = await personWithToken('author');
      const theirs = body('mine', '4', { reusesArchivesOf: first.body.id });
      const refused = await api('POST', '/verifiers', { token: author.token, body: theirs });
      expect(refused.status).toBe(403);
      const plain = await api('POST', '/verifiers', { token: author.token, body: body('mine', '4') });
      expect(plain.status).toBe(201);
    } finally {
      if (before === undefined) delete process.env.VERIFIER_AUTHORS;
      else process.env.VERIFIER_AUTHORS = before;
    }
  });

  it('whose runs carry the earlier one’s manifest, one level only', async () => {
    const [six, seven, eight] = [await makeVerifier('v6'), await makeVerifier('v7'), await makeVerifier('v8')];
    await db.update(verifiers).set({ manifest: v1 }).where(eq(verifiers.id, seven.id));
    await db.update(verifiers).set({ reusesArchivesOf: six.id }).where(eq(verifiers.id, seven.id));
    await db.update(verifiers).set({ reusesArchivesOf: seven.id }).where(eq(verifiers.id, eight.id));
    expect(await reusedArchives(db, eight.id)).toEqual({ verifierId: seven.id, manifest: v1 });
    expect(await reusedArchives(db, six.id)).toBeUndefined();

    // A challenge's check, as a run of the verifier is started.
    const check = Manifest.parse({
      ...v2,
      entrypoints: {
        ...v2.entrypoints,
        check_challenge: {
          inputs: ['challenge'],
          steps: [{ ...v2.entrypoints.verify.steps[2], name: 'look', group: 'b', inputs: ['job.challenge'] }],
        },
      },
    });
    await db.update(verifiers).set({ manifest: check }).where(eq(verifiers.id, eight.id));
    await imagesCopied(check);
    await makeChallenge('collatz');
    const [challenge] = await db
      .update(challenges)
      .set({ bundleSha256: sha('c') })
      .returning();
    const [verifier] = await db.select().from(verifiers).where(eq(verifiers.id, eight.id));
    const account = (await makeTrader('creator')).id;
    await expect(requireChecked(challenge, verifier, account, db, now)).rejects.toMatchObject({ status: 503 });
    const [run] = await db.select().from(runs);
    expect(run.payload.reuses).toEqual({ verifierId: seven.id, manifest: v1 });
  });
});

describe('F-41-AC2: a job whose key has no archive under the new verifier', () => {
  it('starts from the earlier verifier’s archive for the same job, read-only', async () => {
    const old = await earlier('7', ['m']);
    const { run, job } = await upToDeps(v2, reuses);
    // Its own key is as it would be without the link.
    expect(job.archiveKey).not.toBe(old);
    const reports = await reportsOf(db, run.id);
    const unlinked = { ...run, payload: { ...run.payload, reuses: undefined } };
    const entry = planOf(unlinked, reports);
    expect(
      archiveKey(
        unlinked,
        entry,
        entry.steps.find((s) => s.name === 'deps-0')!,
        reports,
      ),
    ).toBe(job.archiveKey);

    const l = (await lease())!;
    expect(l.jobId).toBe(job.id);
    // The earlier one has all that is wanted, but this verifier's step runs on it: it checks what it reuses.
    expect(l.steps[0].archive).toMatchObject({ sha256: sha('7'), bytes: 5, complete: false });
    expect(pathOf(l.steps[0].archive!.url)).toBe(`/b/${archiveObject(old, sha('7'))}`);
    expect(await jobOf(job.runId, 'a-0')).toMatchObject({ archiveFrom: sha('7'), archiveBase: old });
  });
});

describe('F-41-AC3: what the job adds', () => {
  it('is stored under the new verifier’s key, and the earlier archive stays as it was', async () => {
    const old = await earlier('7', ['m']);
    const before = await archiveAt(old);
    const { run, job } = await upToDeps(v2, reuses, ['m', 'n']);
    now = new Date(now.getTime() + 60_000);
    const l = (await lease())!;
    const files = [{ kind: 'output', ref: 'deps-0.lib', sha256: sha('8'), bytes: 5 }];
    const { uploads } = await (await post(`/v1/jobs/${l.jobId}/uploads`, l.token, { leaseNo: 1, files })).json();
    expect(pathOf(uploads[0].url)).toBe(`/b/${archiveObject(job.archiveKey!, sha('8'))}`);
    await tell(l, lib('8', ['m', 'n']));

    expect(await archiveAt(old)).toEqual(before);
    expect(await archiveAt(job.archiveKey!)).toMatchObject({ sha256: sha('8'), has: ['m', 'n'], base: null });
    expect(await db.select().from(staleObjects)).toEqual([]);
    const judge = (await lease())!;
    expect(judge.jobId).toBe((await jobOf(run.id, 'b')).id);
    const input = judge.inputs['deps-0.lib'];
    expect('url' in input && pathOf(input.url)).toBe(`/b/${archiveObject(job.archiveKey!, sha('8'))}`);
  });

  it('when nothing, is the earlier object, read where it is, until the new key’s archive grows', async () => {
    const old = await earlier('7', ['m']);
    const before = await archiveAt(old);
    const { run, job } = await upToDeps(v2, reuses);
    const key = job.archiveKey!;
    now = new Date(now.getTime() + 60_000);
    // The node uploads nothing: the archive is the one it was given.
    await tell((await lease())!, lib('7', ['m']));
    expect(await archiveAt(old)).toEqual(before);
    expect(await archiveAt(key)).toMatchObject({ sha256: sha('7'), has: ['m'], base: old, complete: true });
    const judge = (await lease())!;
    const input = judge.inputs['deps-0.lib'];
    expect('url' in input && pathOf(input.url)).toBe(`/b/${archiveObject(old, sha('7'))}`);
    await tell(judge, accept);
    expect((await db.select().from(runs).where(eq(runs.id, run.id)))[0].result).toMatchObject({ verdict: 'passed' });

    // The next run of the new verifier has its own archive, checked: served without a node, read where it is.
    const { run: again } = await upToDeps(v2, reuses);
    expect(await jobOf(again.id, 'a-0')).toMatchObject({ status: 'done', nodeId: null, archiveBase: old });
    const next = (await lease())!;
    const read = next.inputs['deps-0.lib'];
    expect('url' in read && pathOf(read.url)).toBe(`/b/${archiveObject(old, sha('7'))}`);
    await tell(next, accept);

    // The earlier verifier grows its own: its old object is on its way out, but stays while the new one reads it.
    const { run: older } = await upToDeps(v1, undefined, ['m', 'o']);
    await tell((await lease())!, lib('9', ['m', 'o']));
    await tell((await lease())!, accept);
    expect((await jobOf(older.id, 'a-0')).archiveKey).toBe(old);
    expect(await archiveAt(key)).toMatchObject({ sha256: sha('7'), base: old });
    const gone: string[] = [];
    const clean = (days: number) =>
      cleanArchives(db, async (o) => void gone.push(o), { now: new Date(now.getTime() + days * 86_400_000) });
    expect(await clean(3)).toBe(0);
    expect(gone).toEqual([]);

    // Once the new one grows its own, the object goes after the usual while: nothing is deleted under the new key.
    const { job: grows } = await upToDeps(v2, reuses, ['m', 'n']);
    const l = (await lease())!;
    expect(l.jobId).toBe(grows.id);
    expect(l.steps[0].archive).toMatchObject({ sha256: sha('7'), complete: false });
    expect(pathOf(l.steps[0].archive!.url)).toBe(`/b/${archiveObject(old, sha('7'))}`);
    await tell(l, lib('8', ['m', 'n']));
    expect(await archiveAt(key)).toMatchObject({ sha256: sha('8'), has: ['m', 'n'], base: null });
    expect(await clean(1)).toBe(0);
    expect(await clean(3)).toBe(1);
    expect(gone).toEqual([archiveObject(old, sha('7'))]);
  });

  it('is nothing of the earlier one when its step didn’t end well', async () => {
    await earlier('7', ['m']);
    const { job } = await upToDeps(v2, reuses);
    await tell((await lease())!, { ...lib('7', ['m']), end: { kind: 'exited', code: 1 } });
    expect(await archiveAt(job.archiveKey!)).toBeUndefined();
  });
});

describe('F-41-AC4: as today', () => {
  it('without a link', async () => {
    await earlier('7', ['m']);
    const { job } = await upToDeps(v2);
    const l = (await lease())!;
    expect(l.jobId).toBe(job.id);
    expect(l.steps[0].archive).toBeNull();
    await tell(l, lib('8', ['m']));
    expect(await archiveAt(job.archiveKey!)).toMatchObject({ sha256: sha('8'), base: null });
  });

  it('without a matching earlier archive', async () => {
    // The earlier one has an archive, of another item.
    await earlier('7', ['m'], 'other');
    const { job } = await upToDeps(v2, reuses);
    const l = (await lease())!;
    expect(l.jobId).toBe(job.id);
    expect(l.steps[0].archive).toBeNull();
    expect(await jobOf(job.runId, 'a-0')).toMatchObject({ archiveFrom: null, archiveBase: null });
  });

  it('once the new verifier has its own archive', async () => {
    await earlier('7', ['m']);
    const { job } = await upToDeps(v2, reuses, ['m', 'n']);
    await tell((await lease())!, lib('8', ['m', 'n']));
    await tell((await lease())!, accept);
    await earlier('9', ['m', 'p']);
    const { job: next } = await upToDeps(v2, reuses, ['m', 'n', 'q']);
    expect(next.archiveKey).toBe(job.archiveKey);
    const l = (await lease())!;
    expect(l.steps[0].archive).toMatchObject({ sha256: sha('8') });
    expect(pathOf(l.steps[0].archive!.url)).toBe(`/b/${archiveObject(job.archiveKey!, sha('8'))}`);
  });
});
