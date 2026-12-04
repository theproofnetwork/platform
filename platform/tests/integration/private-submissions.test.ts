import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markets, submissions, verifiers, type Submission } from '@/db/schema';
import { fetches, wallets, type RunPayload } from '@/db/verify-schema';
import { VERIFY } from '@/lib/contract';
import { firstSlice } from '@/server/compute/queue';
import { fakeSnapshotter, setSnapshotter } from '@/server/snapshots';
import { queueSnapshotter } from '@/server/snapshots/queue';
import { copySubmission, finishSnapshots } from '@/server/submissions';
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
  expect([res.status, res.body.status]).toEqual([201, 'snapshotting']);
  // Copied now, as the minute's `finishSnapshots` would.
  await copySubmission(res.body.id, db);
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
    expect(res.body).toMatchObject({ submitter: 'carol', status: 'snapshotting' });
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

describe('submitting doesn’t tell that another account submitted a commit (issue #144)', () => {
  // #151 review, item 2: copies are shared by (repository, commit), so the answer must not depend on one being there.
  const known = hex('8', 40);
  const unknown = hex('9', 40);
  const fetchOf = async (commit: string) => (await db.select().from(fetches).where(eq(fetches.commit, commit)))[0];
  /** As a node reports a copy it made. */
  const copied = (commit: string) =>
    db
      .update(fetches)
      .set({
        status: 'done',
        result: { sha256: hex('3', 64), bundleSha256: hex('5', 64), bytes: 1, keptFile: null },
        endedAt: new Date(),
      })
      .where(eq(fetches.commit, commit));
  // `market` resolved YES with the pass: these go to one of their own.
  let open: string;
  beforeEach(async () => {
    open = await otherMarket();
  });
  const post = (token: string, commitChar: string) =>
    api('POST', `/markets/${open}/submissions`, { token, body: { locator: locator(commitChar) } });
  const mine = async (accountId: string, commit: string) =>
    db
      .select()
      .from(submissions)
      .where(and(eq(submissions.accountId, accountId), eq(submissions.commit, commit)));

  /** Bob's submission of `known`, copied by a node, as the queue does it. */
  async function bobSubmitsKnown() {
    setSnapshotter(queueSnapshotter({ waitMs: 0, db: () => db }));
    const bob = await post(people.submitter.token, '8');
    expect([bob.status, bob.body.status]).toEqual([201, 'snapshotting']);
    await finishSnapshots(db);
    expect((await fetchOf(known)).status).toBe('queued');
    await copied(known);
    await finishSnapshots(db);
    expect((await db.select().from(submissions).where(eq(submissions.id, bob.body.id)))[0].status).toBe('queued');
  }

  afterEach(() => setSnapshotter(fakeSnapshotter()));

  it('issue #144: a known and an unknown commit are both answered snapshotting, and the minute goes on', async () => {
    await bobSubmitsKnown();
    const a = await post(people.trader.token, '8');
    const b = await post(people.trader.token, '9');
    // What may differ: the submission itself and its commit.
    const own = ['id', 'url', 'locator', 'sourceUrl', 'createdAt', 'countsAt'];
    const shape = (body: Record<string, unknown>) => Object.entries(body).filter(([key]) => !own.includes(key));
    expect([a.status, a.body.status]).toEqual([201, 'snapshotting']);
    expect([b.status, b.body.status]).toEqual([201, 'snapshotting']);
    expect(shape(a.body)).toEqual(shape(b.body));
    // Nothing was looked up yet: the unknown commit's copy is asked for by the minute, not by the request.
    expect(await fetchOf(unknown)).toBeUndefined();
    await finishSnapshots(db);
    expect((await mine(people.trader.account.id, known))[0].status).toBe('queued');
    expect((await mine(people.trader.account.id, unknown))[0].status).toBe('snapshotting');
  });

  it('issue #144: an account that can’t pay for its run is refused for a known and an unknown commit alike', async () => {
    // Carol has one run waiting, and exactly the first slice of one more: enough for the first check, not for both.
    setSnapshotter(fakeSnapshotter());
    const waiting = await post(people.trader.token, '7');
    expect((await copySubmission(waiting.body.id, db)).status).toBe('queued');
    await bobSubmitsKnown();
    const [verifier] = await db.select().from(verifiers).where(eq(verifiers.slug, 'lean'));
    const payload: RunPayload = { manifest: verifier.manifest, params: {}, inputs: {}, resources: {} };
    const slice = firstSlice({ entrypoint: VERIFY, payload });
    await db
      .update(wallets)
      .set({ freeMicro: slice, paidMicro: 0n, freeAt: new Date() })
      .where(eq(wallets.accountId, people.trader.account.id));
    for (const char of ['8', '9']) {
      const res = await post(people.trader.token, char);
      expect([res.status, res.body.error.code]).toEqual([402, 'quota_exhausted']);
    }
    expect(await mine(people.trader.account.id, known)).toEqual([]);
    expect(await mine(people.trader.account.id, unknown)).toEqual([]);
  });

  it('issue #144: an account at its limit of copies is refused for a known and an unknown commit alike', async () => {
    await bobSubmitsKnown();
    for (const n of [1, 2, 3, 4, 5])
      await db.insert(fetches).values({
        accountId: people.trader.account.id,
        repoUrl: 'https://github.com/example/other',
        commit: hex(String(n), 40),
        keepFile: '',
        createdAt: new Date(),
      });
    for (const char of ['8', '9']) {
      const res = await post(people.trader.token, char);
      expect([res.status, res.body.error.code]).toEqual([429, 'too_many_snapshots']);
    }
  });
});

describe('trading once a submission passed (issue #144)', () => {
  // #151 review, item 4: a pass is public from the moment it is recorded, before its markets resolve YES.
  it('issue #144: a market with a passed submission that counts takes no orders and no quotes', async () => {
    const open = await otherMarket();
    const order = { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '1000000000' };
    const id = await submit(people.submitter.token, '3', open);
    // A submission that hasn't passed stops nothing.
    expect((await api('POST', `/markets/${open}/orders`, { token: people.trader.token, body: order })).status).toBe(
      201,
    );
    // As between recording the verdict and resolving the markets.
    await setStatus(id, 'passed');
    const quote = await api('POST', `/markets/${open}/quote`, { body: { outcome: 'yes', sharesMicro: '1000000' } });
    expect([quote.status, quote.body.error.code]).toEqual([409, 'market_not_open']);
    const res = await api('POST', `/markets/${open}/orders`, { token: people.trader.token, body: order });
    expect([res.status, res.body.error.code]).toEqual([409, 'market_not_open']);
  });

  it('issue #144: a pass made after the due date doesn’t stop trading on that market', async () => {
    const open = await otherMarket();
    const id = await submit(people.submitter.token, '3', open);
    await setStatus(id, 'passed');
    const [m] = await db.select().from(markets).where(eq(markets.id, open));
    await db
      .update(submissions)
      .set({ createdAt: new Date(m.dueAt.getTime() + 1) })
      .where(eq(submissions.id, id));
    const order = { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '1000000000' };
    expect((await api('POST', `/markets/${open}/orders`, { token: people.trader.token, body: order })).status).toBe(
      201,
    );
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
    // Said once there is one to say (#389): no "0 proofs submitted" for a reader who may see none.
    if (n === 0) expect(html).not.toMatch(/proofs? submitted/);
    else expect(html).toContain(`${n} proof${n === 1 ? '' : 's'} submitted`);
  });

  it.each(READERS)('issue #144: a profile never counts hidden submissions for the %s', async (reader) => {
    // Dave has only a submission being checked; every account has a profile since #262.
    const dave = await personWithToken('dave');
    await submit(dave.token, '3', await otherMarket());
    const visible = reader === 'admin';
    const res = await api('GET', '/accounts/dave', { token: tokenOf(reader) });
    expect([res.status, res.body.submissionCount]).toEqual([200, visible ? 1 : 0]);
    const own = await api('GET', '/accounts/dave', { token: dave.token });
    expect([own.status, own.body.submissionCount]).toEqual([200, 1]);

    page.viewer = viewerOf(reader);
    const rendered = ProfilePage({ params: Promise.resolve({ handle: 'dave' }), searchParams: Promise.resolve({}) });
    await expect(rendered).resolves.toBeTruthy();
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
    // The page streams its form (#289): what the boundary renders once read.
    const form = el.props.children.props.children;
    const live = await form.type(form.props);
    const items: { id: string }[] = live.props.initial.submissions.items;
    expect(items.map((s) => s.id).toSorted()).toEqual(visibleIds(reader).toSorted());
  });
});
