import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { submissions, verifiers } from '@/db/schema';
import { jobs, nodes, runs } from '@/db/verify-schema';
import { Manifest, type StepReport } from '@/lib/contract';
import { lease, report } from '@/server/compute/queue';
import { retrySubmission } from '@/server/operators';
import { progressOf as progressOfSubmissions } from '@/server/progress';
import { copySubmission } from '@/server/submissions';
import type { Viewer } from '@/server/auth';
import { decide, LEAN, STAND_IN_IMAGE } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeVerifier, resetDatabase } from './helpers';

/**
 * Issue #301: a submitter sees how far the run of their submission is. `progress` on a submission lists its
 * verifier's steps, done, running, queued or still to come; the list of their submissions on a problem's page says
 * which step runs and links to the submission's page, which shows them all. Only while it waits for a verdict, and
 * only to whoever sees the submission: its submitter and admins (issue #144).
 */

const page = vi.hoisted(() => ({ viewer: null as Viewer | null }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', async (actual) => ({
  ...(await actual<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh() {}, push() {} }),
}));
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => page.viewer,
}));

const { default: SubmissionPage } = await import('@/app/submissions/[id]/page');

const SMALL = { cpus: 1, memoryMb: 128, diskMb: 16 };
const sha = 'a'.repeat(64);
const step = (name: string, group: string, inputs: string[], more: object = {}) => ({
  name,
  group,
  image: STAND_IN_IMAGE,
  command: ['x'],
  inputs,
  limits: { pids: 10 },
  ...more,
});

/** A list, a fan-out over it, and a build and a check that run together in one group. */
const FOUR_STEPS = Manifest.parse({
  version: 1,
  name: 'four',
  parameters: LEAN,
  groups: {
    prep: { min: SMALL, default: SMALL },
    part: { min: SMALL, default: SMALL },
    check: { min: SMALL, default: SMALL },
  },
  entrypoints: {
    verify: {
      inputs: ['challenge', 'submission'],
      steps: [
        step('list', 'prep', ['job.submission'], { outputs: [{ name: 'items', maxBytes: 1000, json: true }] }),
        step('part', 'part', ['job.submission'], {
          outputs: [{ name: 'out', maxBytes: 1000 }],
          forEach: { list: 'list.items', max: 5 },
        }),
        step('build', 'check', ['part.out'], { outputs: [{ name: 'out', maxBytes: 1000 }], untrusted: true }),
        step('judge', 'check', ['job.challenge', 'build.out'], { check: true }),
      ],
    },
  },
});

const hex = (char: string, length: number) => char.repeat(length);
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const ran = (name: string, outputs: StepReport['outputs'] = []): StepReport => ({
  step: name,
  end: { kind: 'exited', code: 0 },
  outputs,
});
const out = (name: string, value?: StepReport['outputs'][number]['value']) => ({
  name,
  sha256: sha,
  bytes: 1,
  ...(value === undefined ? {} : { value }),
});

type Person = Awaited<ReturnType<typeof personWithToken>>;
let bob: Person;
let carol: Person;
let admin: Person;
let problemId: string;
let marketId: string;
let submissionId: string;

async function submit(commitChar: string) {
  const posted = await api('POST', `/markets/${marketId}/submissions`, {
    token: bob.token,
    body: {
      locator: {
        git: { repoUrl: 'https://github.com/example/solution', commit: hex(commitChar, 40) },
        params: { module: 'Solution' },
      },
    },
  });
  expect(posted.status).toBe(201);
  expect((await copySubmission(posted.body.id, db)).status).toBe('queued');
  return posted.body.id as string;
}

const progressOf = async (token?: string, id = submissionId) => {
  const res = await api('GET', `/submissions/${id}`, { token });
  expect(res.status).toBe(200);
  return res.body.progress;
};
const statuses = (progress: { steps: { name: string; status: string; done: number; total: number | null }[] }) =>
  progress.steps.map((s) => `${s.name}:${s.status}:${s.done}/${s.total ?? '?'}`);

/** Leases the next job, as a node would. */
async function take(node = 'n') {
  const leased = await lease(db, node, {});
  expect(leased).not.toBeNull();
  return leased!.job;
}

beforeEach(async () => {
  await resetDatabase();
  const verifier = await makeVerifier('lean');
  await db.update(verifiers).set({ manifest: FOUR_STEPS }).where(eq(verifiers.id, verifier.id));
  const challenge = await makeChallenge('twin');
  bob = await personWithToken('bob');
  carol = await personWithToken('carol');
  admin = await personWithToken('root', ['read', 'trade', 'admin']);
  const opened = await api('POST', '/markets', {
    token: carol.token,
    body: { challenge: challenge.slug, verifier: 'lean', dueAt: inDays(30) },
  });
  expect(opened.status).toBe(201);
  problemId = opened.body.problem.id;
  marketId = opened.body.id;
  const far = new Date(Date.UTC(2100, 0));
  await db
    .insert(nodes)
    .values(
      ['n', 'n0', 'n1'].map((id) => ({ id, tokenSha256: id, expiresAt: far, cpus: 4, memoryMb: 16_384, diskMb: 1000 })),
    );
  submissionId = await submit('b');
  page.viewer = null;
}, 60_000);

afterAll(closePool);

describe('the progress of a run (issue #301)', () => {
  it('F-301-AC1: a waiting submission says which step runs, step by step, in the API', async () => {
    // Nothing ran yet: the first group waits for a machine, the rest for it.
    expect(statuses(await progressOf(bob.token))).toEqual([
      'list:queued:0/1',
      'part:waiting:0/?',
      'build:waiting:0/1',
      'judge:waiting:0/1',
    ]);

    const list = await take();
    const leasing = await progressOf(bob.token);
    expect(statuses(leasing)[0]).toBe('list:running:0/1');
    expect(leasing.steps[0].runningSince).toBe(list.startedAt!.toISOString());
    expect(leasing.steps[3].dependsOn).toEqual(['build']);

    // The list has two items: the fan-out knows how many it runs.
    expect(await report(db, list.id, list.leaseNo, [{ ...ran('list', [out('items', [{}, {}])]), ms: 1750 }])).toBe(
      'done',
    );
    expect((await progressOf(bob.token)).steps[0].durationMs).toBe(1750);
    expect(statuses(await progressOf(bob.token))).toEqual([
      'list:done:1/1',
      'part:queued:0/2',
      'build:waiting:0/1',
      'judge:waiting:0/1',
    ]);

    const first = await take('n0');
    expect(statuses(await progressOf(bob.token))[1]).toBe('part:running:0/2');
    expect(await report(db, first.id, first.leaseNo, [ran(`part-${first.group.slice(5)}`, [out('out')])])).toBe('done');
    expect(statuses(await progressOf(bob.token))[1]).toBe('part:queued:1/2');
    const second = await take('n1');
    expect(await report(db, second.id, second.leaseNo, [ran(`part-${second.group.slice(5)}`, [out('out')])])).toBe(
      'done',
    );

    // Build and check are one group, leased together: both run.
    await take();
    expect(statuses(await progressOf(bob.token))).toEqual([
      'list:done:1/1',
      'part:done:2/2',
      'build:running:0/1',
      'judge:running:0/1',
    ]);

    // The lists read it too: the submitter's own on the problem (what its page polls), and the problem's.
    const mine = await api('GET', `/me/submissions?problemId=${problemId}`, { token: bob.token });
    expect(mine.status).toBe(200);
    expect(mine.body.items.map((s: { id: string }) => s.id)).toEqual([submissionId]);
    expect(statuses(mine.body.items[0].progress)[2]).toBe('build:running:0/1');
    const listed = await api('GET', `/problems/${problemId}/submissions`, { token: bob.token });
    expect(listed.body.items[0].progress).toEqual(mine.body.items[0].progress);
  });

  it('F-301-AC1: once decided, a submission has no progress; before it has a run, neither', async () => {
    await decide(db, submissionId, { verdict: 'rejected', reason: 'sorry' });
    expect(await progressOf(bob.token)).toBeNull();
    await db.update(submissions).set({ status: 'snapshotting' }).where(eq(submissions.id, submissionId));
    expect(await progressOf(bob.token)).toBeNull();
  });

  it('F-301-AC1: after an operator’s retry, the progress is that of the new run', async () => {
    // The first run stalled on its first step.
    const [first] = await db.select().from(runs);
    await db.update(runs).set({ status: 'stalled', endedAt: new Date() }).where(eq(runs.id, first.id));
    await db.update(jobs).set({ status: 'stalled' }).where(eq(jobs.runId, first.id));
    await db.update(submissions).set({ status: 'stalled' }).where(eq(submissions.id, submissionId));
    expect(statuses(await progressOf(bob.token))[0]).toBe('list:stalled:0/1');

    await retrySubmission(submissionId, db);
    expect((await db.select({ subject: runs.subject }).from(runs)).map((r) => r.subject).toSorted()).toEqual([
      `submission:${submissionId}`,
      `submission:${submissionId}:1`,
    ]);
    expect(statuses(await progressOf(bob.token))[0]).toBe('list:queued:0/1');
  });

  it('F-301-AC4: only the submitter and admins see it, as the submission (issue #144)', async () => {
    const own = await progressOf(bob.token);
    expect(own).not.toBeNull();
    expect(await progressOf(admin.token)).toEqual(own);
    for (const token of [carol.token, undefined]) {
      expect((await api('GET', `/submissions/${submissionId}`, { token })).status).toBe(404);
      const listed = await api('GET', `/problems/${problemId}/submissions`, { token });
      expect(listed.body.items).toEqual([]);
    }
    expect((await api('GET', `/me/submissions?problemId=${problemId}`, { token: carol.token })).body.items).toEqual([]);
  });

  it('F-301-AC3: the submission’s page shows the run’s steps to its submitter', async () => {
    const list = await take();
    await report(db, list.id, list.leaseNo, [ran('list', [out('items', [{}])])]);
    page.viewer = { account: bob.account, email: 'bob@example.org', isAdmin: false, needsName: false };
    const { renderToStaticMarkup } = await import('react-dom/server');
    const html = renderToStaticMarkup(
      await SubmissionPage({ params: Promise.resolve({ id: submissionId }), searchParams: Promise.resolve({}) }),
    ).replaceAll('<!-- -->', '');
    expect(html).toContain('Step dependency graph');
    const rows = [...html.matchAll(/data-status="(\w+)"[^]*?font-mono[^>]*>(\w+)</g)].map((m) => `${m[2]}:${m[1]}`);
    expect(rows).toEqual(['list:done', 'part:queued', 'build:waiting', 'judge:waiting']);
    expect(html).toContain('waiting for a machine');

    // Once decided, the page has no steps.
    await decide(db, submissionId, { verdict: 'rejected', reason: 'sorry' });
    const decided = renderToStaticMarkup(
      await SubmissionPage({ params: Promise.resolve({ id: submissionId }), searchParams: Promise.resolve({}) }),
    );
    expect(decided).not.toContain('Step dependency graph');
  });

  it('F-301-AC1: the progress of a list is one query, and none without a waiting submission', async () => {
    await submit('c');
    await submit('d');
    const rows = await db.select().from(submissions);
    expect(rows).toHaveLength(3);
    let queries = 0;
    const counting = { execute: (q: Parameters<typeof db.execute>[0]) => (queries++, db.execute(q)) } as typeof db;
    const progress = await progressOfSubmissions(rows, counting);
    expect([queries, progress.size]).toEqual([1, 3]);
    queries = 0;
    const decided = rows.map((r) => ({ ...r, status: 'rejected' as const }));
    expect((await progressOfSubmissions(decided, counting)).size).toBe(0);
    expect(queries).toBe(0);
  });
});
