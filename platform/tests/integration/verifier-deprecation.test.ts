/**
 * Issue #154: admins deprecate a verifier, usually when a newer version replaces it. It then takes no new
 * challenges and no new markets, but unlike a block, its markets go on: they trade, take submissions and resolve.
 */
import { eq, like } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { prerender } from 'react-dom/static';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, prefetch() {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error('not found');
  },
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

import CreatePage from '@/app/create/page';
import VerifierPage from '@/app/verifiers/[slug]/page';
import { challenges, events, markets, pendingMarkets, problems, submissions, verifiers } from '@/db/schema';
import { createChallenge } from '@/server/challenges';
import { createMarket, trade } from '@/server/engine';
import { copySubmission, createSubmission } from '@/server/submissions';
import { settlePendingMarkets } from '@/server/pending-markets';
import { setDeprecated } from '@/server/verifier-deprecation';
import { decide, decideCheck, standInChecking } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeMarket, makeTrader, makeVerifier, resetDatabase } from './helpers';

const DAY_MS = 86_400_000;
const MAX = 10n ** 15n;
const inDays = (days: number) => new Date(Date.now() + days * DAY_MS);

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

const verifierRow = async (id: string) => (await db.select().from(verifiers).where(eq(verifiers.id, id)))[0];
const marketRow = async (id: string) => (await db.select().from(markets).where(eq(markets.id, id)))[0];

/** The global log is written in the background, after the commit. */
async function loggedEvents(n: number) {
  for (let i = 0; i < 100; i += 1) {
    const rows = await db.select().from(events).where(like(events.kind, 'verifier.%deprecated'));
    if (rows.length >= n) return rows;
    await new Promise((r) => setTimeout(r, 20));
  }
  return db.select().from(events).where(like(events.kind, 'verifier.%deprecated'));
}

/** A market on `lean`, and its newer version `lean-new`. */
async function setUp() {
  const creator = await makeTrader('creator');
  const market = await makeMarket(creator.id);
  const successor = await makeVerifier('lean-new');
  return { creator, market, old: market.verifier, successor };
}

describe('F-154: deprecating a verifier', () => {
  it('F-154-AC1: an admin deprecates a verifier and undoes it, and who and when is recorded', async () => {
    const { old, successor } = await setUp();
    const trader = await personWithToken('trader', ['read', 'trade']);
    const admin = await personWithToken('admin', ['read', 'trade', 'admin']);
    const path = `/verifiers/${old.slug}/deprecate`;
    const body = { deprecated: true, reason: 'lean-new replaces it', successor: successor.slug };

    expect((await api('PUT', path, { body })).status).toBe(401);
    expect((await api('PUT', path, { token: trader.token, body })).status).toBe(403);
    expect((await verifierRow(old.id)).deprecatedAt).toBeNull();

    const before = Date.now();
    const deprecated = await api('PUT', path, { token: admin.token, body });
    expect(deprecated.status).toBe(200);
    expect(deprecated.body.deprecated).toMatchObject({ reason: 'lean-new replaces it', successorId: successor.id });
    const row = await verifierRow(old.id);
    expect(row.deprecatedBy).toBe(admin.account.id);
    expect(row.deprecatedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);

    // Again, by another admin: only the reason and the successor change; the first time and admin stay.
    const other = await personWithToken('other-admin', ['read', 'trade', 'admin']);
    const again = await api('PUT', path, { token: other.token, body: { deprecated: true, reason: 'superseded' } });
    expect(again.body.deprecated).toMatchObject({ reason: 'superseded', successorId: null });
    expect(await verifierRow(old.id)).toMatchObject({ deprecatedBy: admin.account.id, deprecatedAt: row.deprecatedAt });

    // What makes no sense is refused.
    const refused = async (b: object, status: number) =>
      expect((await api('PUT', path, { token: admin.token, body: b })).status).toBe(status);
    await refused({ deprecated: true, successor: old.slug }, 400);
    await refused({ deprecated: true, successor: 'no-such-verifier' }, 404);
    await refused({ deprecated: false, reason: 'why' }, 400);
    await setDeprecated(successor.id, { reason: null, successorId: null }, admin.account.id, db);
    await refused({ deprecated: true, successor: successor.slug }, 400);
    await setDeprecated(successor.id, null, admin.account.id, db);

    const undone = await api('PUT', path, { token: other.token, body: { deprecated: false } });
    expect(undone.status).toBe(200);
    expect(undone.body.deprecated).toBeNull();
    expect(await verifierRow(old.id)).toMatchObject({
      deprecatedAt: null,
      deprecatedBy: null,
      deprecatedReason: null,
      successorId: null,
    });

    // Each change is in the log, with the admin who made it.
    const logged = await loggedEvents(5);
    expect(logged.map((e) => [e.kind, e.accountId])).toEqual(
      expect.arrayContaining([
        ['verifier.deprecated', admin.account.id],
        ['verifier.deprecated', other.account.id],
        ['verifier.undeprecated', other.account.id],
      ]),
    );
  });

  it('F-154-AC2: a deprecated verifier refuses new challenges and new markets with verifier_deprecated', async () => {
    const { creator, market, old, successor } = await setUp();
    const admin = await makeTrader('admin');
    await setDeprecated(old.id, { reason: 'lean-new replaces it', successorId: successor.id }, admin.id, db);
    const alice = await personWithToken('alice');
    const challengesBefore = (await db.select().from(challenges)).length;

    // Another due date on its challenge (the problem page's "another due date").
    const another = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: market.challenge.slug, dueAt: inDays(60).toISOString() },
    });
    expect(another.status).toBe(422);
    expect(another.body.error).toMatchObject({
      code: 'verifier_deprecated',
      details: { successor: { id: successor.id, slug: 'lean-new' } },
    });
    expect(another.body.error.message).toMatch(/lean-new replaces it; use lean-new instead/);

    // A new challenge on it.
    const fresh = await api('POST', '/markets', {
      token: alice.token,
      body: {
        verifier: old.slug,
        dueAt: inDays(60).toISOString(),
        newChallenge: {
          title: 'Fresh',
          locator: {
            git: { repoUrl: 'https://github.com/example/challenges', commit: 'e'.repeat(40) },
            params: { module: 'Challenges', theorem: 'Challenges.fresh' },
          },
        },
      },
    });
    expect(fresh.status).toBe(422);
    expect(fresh.body.error.code).toBe('verifier_deprecated');
    expect((await db.select().from(challenges)).length).toBe(challengesBefore);

    // Below the API too.
    await expect(
      createMarket(
        { challengeId: market.challenge.id, verifierId: old.id, creatorId: creator.id, dueAt: inDays(90) },
        db,
      ),
    ).rejects.toMatchObject({ code: 'verifier_deprecated' });
    await expect(
      createChallenge(
        {
          title: 'x',
          verifierId: old.id,
          createdBy: creator.id,
          locator: {
            git: { repoUrl: 'https://github.com/example/challenges', commit: 'f'.repeat(40) },
            params: { module: 'Challenges', theorem: 'Challenges.x' },
          },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: 'verifier_deprecated' });

    // Undone, it takes markets again.
    await setDeprecated(old.id, null, admin.id, db);
    const reopened = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: market.challenge.slug, dueAt: inDays(60).toISOString() },
    });
    expect(reopened.status).toBe(201);
  });

  it('F-154-AC2: a pending market whose verifier is deprecated before its check ends fails instead of opening', async () => {
    const made = await makeVerifier('lean');
    await db.update(verifiers).set({ manifest: standInChecking }).where(eq(verifiers.id, made.id));
    const challenge = await makeChallenge('collatz', made.id);
    const alice = await personWithToken('alice');
    const admin = await makeTrader('admin');
    const asked = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: challenge.slug, dueAt: inDays(30).toISOString() },
    });
    expect(asked.status).toBe(202);

    await setDeprecated(made.id, { reason: 'superseded', successorId: null }, admin.id, db);
    // Asking for another is refused at once.
    const late = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: challenge.slug, dueAt: inDays(40).toISOString() },
    });
    expect(late.body.error?.code).toBe('verifier_deprecated');

    await decideCheck(db, { challengeId: challenge.id, verifierId: made.id }, { verdict: 'passed', reason: 'ok' });
    await settlePendingMarkets(null, db);
    const [pending] = await db.select().from(pendingMarkets).where(eq(pendingMarkets.id, asked.body.id));
    expect(pending).toMatchObject({ status: 'failed', reason: 'verifier_deprecated', marketId: null });
    expect(await db.select().from(markets)).toEqual([]);
  });

  it('F-154-AC3: its existing markets keep trading, take submissions and resolve as before', async () => {
    const { market, old, successor } = await setUp();
    const admin = await makeTrader('admin');
    const alice = await makeTrader('alice');
    await trade(alice.id, market.marketId, market.yes, 10_000_000n, MAX, null, db);
    await setDeprecated(old.id, { reason: 'superseded', successorId: successor.id }, admin.id, db);

    // Not paused, and it trades.
    expect((await marketRow(market.marketId)).pausedAt).toBeNull();
    const fill = await trade(alice.id, market.marketId, market.no, 5_000_000n, MAX, null, db);
    expect(fill.orderId).toBeTruthy();

    // A submission is taken and runs.
    const prover = await makeTrader('prover');
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: {
        git: { repoUrl: 'https://github.com/example/solution', commit: '1'.repeat(40) },
        params: { module: 'Solution' },
      },
    });
    const copied = await copySubmission(submission.id);
    expect(copied).toMatchObject({ status: 'queued', heldAt: null });

    // Its verdict resolves the market.
    await decide(db, submission.id, { verdict: 'passed', reason: 'ok' });
    expect((await db.select().from(submissions).where(eq(submissions.id, submission.id)))[0].status).toBe('passed');
    expect(await marketRow(market.marketId)).toMatchObject({ status: 'resolved' });
  });

  it('F-154-AC4: the API and the verifier’s page say it is deprecated, and the create flow doesn’t offer it', async () => {
    const { market, old, successor } = await setUp();
    const admin = await makeTrader('admin');
    await setDeprecated(old.id, { reason: 'lean-new replaces it', successorId: successor.id }, admin.id, db);

    const one = await api('GET', `/verifiers/${old.slug}`);
    expect(one.body.deprecated).toEqual({
      at: expect.any(String),
      reason: 'lean-new replaces it',
      successorId: successor.id,
    });
    // Still `ready`: only new challenges and markets are refused.
    expect(one.body.state).toBe('ready');
    const list = await api('GET', '/verifiers');
    const bySlug = new Map(list.body.items.map((v: { slug: string; deprecated: unknown }) => [v.slug, v.deprecated]));
    expect(bySlug.get('lean')).not.toBeNull();
    expect(bySlug.get('lean-new')).toBeNull();
    const shown = await api('GET', `/markets/${market.marketId}`);
    expect(shown.body.verifier.deprecated).toMatchObject({ successorId: successor.id });

    const page = renderToStaticMarkup(await VerifierPage({ params: Promise.resolve({ slug: old.slug }) }));
    expect(page).toContain('Deprecated</strong> since');
    expect(page).toContain('lean-new replaces it');
    expect(page).toContain('href="/verifiers/lean-new"');
    const newPage = renderToStaticMarkup(await VerifierPage({ params: Promise.resolve({ slug: 'lean-new' }) }));
    expect(newPage).not.toContain('Deprecated</strong>');

    // The Create tab offers lean-new, not lean; from the problem page, its statement says why it can't.
    const create = await streamed(await CreatePage({ searchParams: Promise.resolve({}) }));
    expect(create).toContain('href="/verifiers/lean-new"');
    expect(create).not.toContain('href="/verifiers/lean"');
    const [problem] = await db.select().from(problems).where(eq(problems.id, market.problemId));
    const another = await streamed(
      await CreatePage({ searchParams: Promise.resolve({ problem: String(problem.number) }) }),
    );
    expect(another).toContain('Its verifier is deprecated');
  });
});

/** Everything the page streams, once every boundary has resolved. */
async function streamed(node: React.ReactNode): Promise<string> {
  const { prelude } = await prerender(node);
  return new Response(prelude).text();
}
