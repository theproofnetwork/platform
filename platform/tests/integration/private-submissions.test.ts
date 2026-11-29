import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { submissions, type Submission } from '@/db/schema';
import type { Viewer } from '@/server/auth';
import { decide } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeVerifier, resetDatabase } from './helpers';

/**
 * Issue #144 (from #130): a submission is public only once it has passed.
 * Being copied, queued, verifying, stalled, rejected and couldn't-finish
 * submissions are seen only by their submitter and admins, everywhere: the
 * lists, `GET /submissions/{id}`, the evidence, the profile and the pages.
 * To anyone else a hidden one is a 404, as if it didn't exist.
 */

// The pages read their viewer from the request's cookie; here the test says who it is.
const page = vi.hoisted(() => ({ viewer: null as Viewer | null }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
// The profile's send form (issue #70) asks for a router; outside Next there is none.
vi.mock('next/navigation', async (actual) => ({
  ...(await actual<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh() {}, push() {} }),
}));
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => page.viewer,
}));

const { default: SubmissionPage, generateMetadata } = await import('@/app/submissions/[id]/page');
const { default: SubmitPage } = await import('@/app/problems/[slug]/submit/page');
const { default: ProfilePage } = await import('@/app/u/[handle]/page');

type Status = Submission['status'];
const STATUSES: Status[] = ['snapshotting', 'queued', 'verifying', 'stalled', 'rejected', 'couldnt_finish', 'passed'];
const READERS = ['anonymous', 'trader', 'submitter', 'admin'] as const;
type Reader = (typeof READERS)[number];
/** The rule: everyone sees a pass; only the submitter and admins see the rest. */
const sees = (reader: Reader, status: Status) => status === 'passed' || reader === 'submitter' || reader === 'admin';

const hex = (char: string, length: number) => char.repeat(length);
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const locator = (commitChar: string) => ({
  git: { repoUrl: 'https://github.com/example/solution', commit: hex(commitChar, 40) },
  params: { module: 'Solution' },
});

type Person = Awaited<ReturnType<typeof personWithToken>>;
let people: Record<Exclude<Reader, 'anonymous'>, Person>;
let market: { id: string; problem: { id: string; number: number } };
/** Bob's submission in each status, by status. */
let byStatus: Record<Status, string>;

const tokenOf = (reader: Reader) => (reader === 'anonymous' ? undefined : people[reader].token);
const viewerOf = (reader: Reader): Viewer | null =>
  reader === 'anonymous'
    ? null
    : {
        account: people[reader].account,
        email: `${reader}@example.org`,
        isAdmin: reader === 'admin',
        needsName: false,
      };

async function submit(token: string, commitChar: string, marketId = market.id) {
  const res = await api('POST', `/markets/${marketId}/submissions`, { token, body: { locator: locator(commitChar) } });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

/** A market on a challenge of its own: `market` resolved YES with the pass. */
async function otherMarket() {
  const other = await makeChallenge('other');
  const opened = await api('POST', '/markets', {
    token: people.trader.token,
    body: { challenge: other.slug, verifier: 'lean', dueAt: inDays(30) },
  });
  expect(opened.status).toBe(201);
  return opened.body.id as string;
}

async function setStatus(id: string, status: Status) {
  await db.update(submissions).set({ status }).where(eq(submissions.id, id));
}

/** Seven submissions by the submitter, one in each status; the decided ones decided as a node would. */
async function submitInEveryStatus() {
  const ids = {} as Record<Status, string>;
  const chars = 'bcdef12';
  for (const [i, status] of STATUSES.entries()) ids[status] = await submit(people.submitter.token, chars[i]);
  await setStatus(ids.snapshotting, 'snapshotting');
  await setStatus(ids.verifying, 'verifying');
  await setStatus(ids.stalled, 'stalled');
  await decide(db, ids.rejected, { verdict: 'rejected', reason: 'sorry' });
  await decide(db, ids.couldnt_finish, { verdict: 'couldnt_finish', reason: 'timeout' });
  await decide(db, ids.passed, { verdict: 'passed', reason: 'ok' });
  const rows = await db.select().from(submissions);
  for (const status of STATUSES) expect(rows.find((r) => r.id === ids[status])?.status).toBe(status);
  return ids;
}

const visibleIds = (reader: Reader) => STATUSES.filter((s) => sees(reader, s)).map((s) => byStatus[s]);
const ids = (body: { items: { id: string }[] }) => body.items.map((s) => s.id).toSorted();

beforeEach(async () => {
  await resetDatabase();
  await makeVerifier('lean');
  const twin = await makeChallenge('twin');
  people = {
    trader: await personWithToken('carol'),
    submitter: await personWithToken('bob'),
    admin: await personWithToken('root', ['read', 'trade', 'admin']),
  };
  const opened = await api('POST', '/markets', {
    token: people.trader.token,
    body: { challenge: twin.slug, verifier: 'lean', dueAt: inDays(30) },
  });
  expect(opened.status).toBe(201);
  market = opened.body;
  byStatus = await submitInEveryStatus();
  page.viewer = null;
}, 60_000);

afterAll(closePool);

describe('the lists (issue #144)', () => {
  it.each(READERS)('issue #144: GET /markets/{id}/submissions shows the %s only what it may see', async (reader) => {
    const res = await api('GET', `/markets/${market.id}/submissions`, { token: tokenOf(reader) });
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(visibleIds(reader).toSorted());
  });

  it.each(READERS)('issue #144: GET /problems/{id}/submissions shows the %s only what it may see', async (reader) => {
    const res = await api('GET', `/problems/${market.problem.id}/submissions`, { token: tokenOf(reader) });
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual(visibleIds(reader).toSorted());
  });

  it.each(READERS)('issue #144: status= on both lists filters within what the %s may see', async (reader) => {
    for (const status of STATUSES) {
      const expected = sees(reader, status) ? [byStatus[status]] : [];
      for (const path of [`/problems/${market.problem.id}`, `/markets/${market.id}`]) {
        const res = await api('GET', `${path}/submissions?status=${status}`, { token: tokenOf(reader) });
        expect(res.status).toBe(200);
        expect([status, ids(res.body)]).toEqual([status, expected]);
      }
    }
  });

  it('issue #144: paging never reveals a hidden submission', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const res = await api('GET', `/problems/${market.problem.id}/submissions?limit=1${q}`);
      seen.push(...res.body.items.map((s: { id: string }) => s.id));
      cursor = res.body.nextCursor;
    } while (cursor);
    expect(seen).toEqual([byStatus.passed]);
  });

  it('issue #144: GET /me/submissions still lists all of your own', async () => {
    const res = await api('GET', '/me/submissions', { token: people.submitter.token });
    expect(ids(res.body)).toEqual(Object.values(byStatus).toSorted());
    expect((await api('GET', '/me/submissions', { token: people.trader.token })).body.items).toEqual([]);
  });
});

describe('one submission (issue #144)', () => {
  it.each(READERS)('issue #144: GET /submissions/{id} is a 404 to the %s for what it may not see', async (reader) => {
    for (const status of STATUSES) {
      const res = await api('GET', `/submissions/${byStatus[status]}`, { token: tokenOf(reader) });
      if (sees(reader, status)) {
        expect([status, res.status, res.body.status]).toEqual([status, 200, status]);
      } else {
        // Exactly what a submission that doesn't exist answers: its existence isn't revealed.
        const none = await api('GET', `/submissions/00000000-0000-4000-8000-000000000000`, { token: tokenOf(reader) });
        expect([status, res.status, res.body]).toEqual([status, 404, none.body]);
      }
    }
  });

  it.each(READERS)('issue #144: the evidence is a 404 to the %s for what it may not see', async (reader) => {
    for (const status of ['rejected', 'couldnt_finish', 'passed'] as const) {
      const admin = await api('GET', `/submissions/${byStatus[status]}/evidence`, { token: people.admin.token });
      expect([status, admin.status]).toEqual([status, 200]);
      const res = await api('GET', `/submissions/${byStatus[status]}/evidence`, { token: tokenOf(reader) });
      expect([status, res.status]).toEqual([status, sees(reader, status) ? 200 : 404]);
    }
  });

  it('issue #144: an admin is an admin only with the admin scope', async () => {
    const readOnly = await personWithToken('root2', ['read']);
    const res = await api('GET', `/submissions/${byStatus.queued}`, { token: readOnly.token });
    expect(res.status).toBe(404);
  });
});

describe('submitting again (issue #144)', () => {
  it('issue #144: another account submitting a rejected locator gets its own submission, not the rejection', async () => {
    const open = await otherMarket();
    const first = await submit(people.submitter.token, 'f', open);
    await decide(db, first, { verdict: 'rejected', reason: 'sorry' });
    const res = await api('POST', `/markets/${open}/submissions`, {
      token: people.trader.token,
      body: { locator: locator('f') },
    });
    expect(res.status).toBe(201);
    expect(res.body.id).not.toBe(first);
    expect(res.body).toMatchObject({ submitter: 'carol', status: 'queued' });
  });

  it('issue #144: the submitter gets their own rejection back, and anyone a pass', async () => {
    const own = await api('POST', `/markets/${market.id}/submissions`, {
      token: people.submitter.token,
      body: { locator: locator('f') },
    });
    expect([own.status, own.body.id]).toEqual([200, byStatus.rejected]);
    // A pass is public: another account submitting it gets it back, without a new run.
    const pass = await api('POST', `/markets/${market.id}/submissions`, {
      token: people.trader.token,
      body: { locator: locator('2') },
    });
    expect([pass.status, pass.body.id]).toEqual([200, byStatus.passed]);
  });
});

describe('the profile (issue #144)', () => {
  it.each(READERS)('issue #144: the submission count shown to the %s counts only what it may see', async (reader) => {
    const res = await api('GET', '/accounts/bob', { token: tokenOf(reader) });
    expect(res.status).toBe(200);
    expect(res.body.submissionCount).toBe(visibleIds(reader).length);

    // An admin's view of another profile has the ban control, which needs the app router: the API covers it.
    if (reader === 'admin') return;
    page.viewer = viewerOf(reader);
    const { renderToStaticMarkup } = await import('react-dom/server');
    const html = renderToStaticMarkup(
      await ProfilePage({ params: Promise.resolve({ handle: 'bob' }), searchParams: Promise.resolve({}) }),
    ).replaceAll('<!-- -->', '');
    const n = visibleIds(reader).length;
    expect(html).toContain(`${n} proof${n === 1 ? '' : 's'} submitted`);
  });

  it.each(READERS)('issue #144: a profile made only by hidden submissions is a 404 to the %s', async (reader) => {
    // Bob's pass makes his profile; Dave has only a submission being checked.
    const dave = await personWithToken('dave');
    await submit(dave.token, '3', await otherMarket());
    const visible = reader === 'admin';
    const res = await api('GET', '/accounts/dave', { token: tokenOf(reader) });
    expect(res.status).toBe(visible ? 200 : 404);
    const own = await api('GET', '/accounts/dave', { token: dave.token });
    expect([own.status, own.body.submissionCount]).toEqual([200, 1]);
    for (const path of ['/accounts/dave/positions', '/accounts/dave/comments']) {
      expect((await api('GET', path, { token: tokenOf(reader) })).status).toBe(visible ? 200 : 404);
    }

    page.viewer = viewerOf(reader);
    const rendered = ProfilePage({ params: Promise.resolve({ handle: 'dave' }), searchParams: Promise.resolve({}) });
    if (visible) await expect(rendered).resolves.toBeTruthy();
    else await expect(rendered).rejects.toMatchObject({ digest: expect.stringMatching(/;404$/) });
  });
});

describe('the pages (issue #144)', () => {
  it.each(READERS)('issue #144: /submissions/{id} is not found for the %s where it may not see it', async (reader) => {
    page.viewer = viewerOf(reader);
    for (const status of STATUSES) {
      const props = { params: Promise.resolve({ id: byStatus[status] }), searchParams: Promise.resolve({}) };
      const rendered = SubmissionPage(props);
      if (sees(reader, status)) {
        await expect(rendered).resolves.toBeTruthy();
        expect((await generateMetadata(props)).title).toMatch(/A proof by @bob/);
      } else {
        await expect(rendered).rejects.toMatchObject({ digest: expect.stringMatching(/;404$/) });
        expect(await generateMetadata(props)).toEqual({});
      }
    }
  });

  it.each(READERS)('issue #144: the submit page lists for the %s only what it may see', async (reader) => {
    page.viewer = viewerOf(reader);
    const el = await SubmitPage({
      params: Promise.resolve({ slug: String(market.problem.number) }),
      searchParams: Promise.resolve({}),
    });
    const items: { id: string }[] = el.props.children.props.initial.submissions.items;
    expect(items.map((s) => s.id).toSorted()).toEqual(visibleIds(reader).toSorted());
  });
});
