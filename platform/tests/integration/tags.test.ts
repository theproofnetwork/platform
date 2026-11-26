import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { challenges, markets } from '@/db/schema';
import { createMarket } from '@/server/engine';
import { countMarkets, listMarkets } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeVerifier, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const DAY = 86_400_000;

/** A market on a new challenge (and so a new problem) titled `title`, due in `dueInDays`. */
async function market(creatorId: string, verifierId: string, title: string, dueInDays = 30) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const challenge = await makeChallenge(slug, verifierId);
  await db.update(challenges).set({ title }).where(eq(challenges.id, challenge.id));
  const created = await createMarket(
    { challengeId: challenge.id, verifierId, creatorId, dueAt: new Date(Date.now() + dueInDays * DAY) },
    db,
  );
  const [row] = await db.select().from(markets).where(eq(markets.id, created.marketId));
  return row;
}

/** Another market on `on`'s problem, due in `dueInDays`. */
async function sibling(on: { challengeId: string; verifierId: string }, creatorId: string, dueInDays: number) {
  const created = await createMarket(
    {
      challengeId: on.challengeId,
      verifierId: on.verifierId,
      creatorId,
      dueAt: new Date(Date.now() + dueInDays * DAY),
    },
    db,
  );
  const [row] = await db.select().from(markets).where(eq(markets.id, created.marketId));
  return row;
}

const titles = (items: { challenge: { title: string } }[]) => items.map((m) => m.challenge.title).sort();

describe('problem tags', () => {
  it('lets the problem’s creator or an admin set its tags, in their one spelling', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const admin = await personWithToken('root', ['read', 'trade', 'admin']);
    const lean = await makeVerifier();
    const m = await market(alice.account.id, lean.id, 'Riemann hypothesis');

    const tags = ['Millennium Problem', 'millennium-problem', 'analytic_number  theory', 'Erdős problem'];
    expect((await api('PUT', `/problems/${m.problemId}/tags`, { body: { tags } })).status).toBe(401);
    const forbidden = await api('PUT', `/problems/${m.problemId}/tags`, { token: bob.token, body: { tags } });
    expect(forbidden.status).toBe(403);

    const put = await api('PUT', `/problems/${m.problemId}/tags`, { token: alice.token, body: { tags } });
    expect(put.status).toBe(200);
    expect(put.body.tags).toEqual(['millennium problem', 'analytic number theory', 'erdős problem']);

    const problem = (await api('GET', `/problems/${m.problemId}`)).body;
    expect(problem.tags).toEqual(['millennium problem', 'analytic number theory', 'erdős problem']);
    expect(problem.markets[0].problem.tags).toEqual(problem.tags);

    const byAdmin = await api('PUT', `/problems/${m.problemId}/tags`, {
      token: admin.token,
      body: { tags: ['millennium problem'] },
    });
    expect(byAdmin.body.tags).toEqual(['millennium problem']);
  });

  it('refuses what can’t be a tag, and too many', async () => {
    const alice = await personWithToken('alice');
    const lean = await makeVerifier();
    const m = await market(alice.account.id, lean.id, 'Riemann hypothesis');
    const put = (tags: unknown) => api('PUT', `/problems/${m.problemId}/tags`, { token: alice.token, body: { tags } });

    expect((await put(['<script>'])).status).toBe(400);
    expect((await put(['   '])).status).toBe(400);
    expect((await put(['x'.repeat(41)])).status).toBe(400);
    expect((await put(Array.from({ length: 11 }, (_, i) => `tag ${i}`))).status).toBe(400);
    // Repeats count once.
    expect((await put(Array.from({ length: 12 }, () => 'same'))).body.tags).toEqual(['same']);
    expect((await put([])).body.tags).toEqual([]);
  });

  it('finds problems by tag: the tag filter, tag: in a search, and the list of tags', async () => {
    const alice = await personWithToken('alice');
    const lean = await makeVerifier();
    const riemann = await market(alice.account.id, lean.id, 'Riemann hypothesis');
    const pnp = await market(alice.account.id, lean.id, 'P versus NP');
    const collatz = await market(alice.account.id, lean.id, 'Collatz conjecture');
    const tag = (id: string, tags: string[]) =>
      api('PUT', `/problems/${id}/tags`, { token: alice.token, body: { tags } });
    await tag(riemann.problemId, ['millennium problem', 'number theory']);
    await tag(pnp.problemId, ['millennium problem']);
    await tag(collatz.problemId, ['number theory']);

    const list = async (query: string) => titles((await api('GET', `/markets?${query}`)).body.items);
    expect(await list('tag=Millennium-Problem')).toEqual(['P versus NP', 'Riemann hypothesis']);
    expect(await list(`q=${encodeURIComponent('tag:"millennium problem"')}`)).toEqual([
      'P versus NP',
      'Riemann hypothesis',
    ]);
    expect(await list(`q=${encodeURIComponent('tags:number-theory -tag:millennium_problem')}`)).toEqual([
      'Collatz conjecture',
    ]);
    expect(await list(`q=${encodeURIComponent('tag:"number theory" riemann')}`)).toEqual(['Riemann hypothesis']);
    expect((await api('GET', '/markets?tag=%3Cb%3E')).status).toBe(400);

    const tags = (await api('GET', '/tags')).body.items;
    expect(tags).toEqual([
      { tag: 'millennium problem', problems: 2 },
      { tag: 'number theory', problems: 2 },
    ]);
    // Only problems with an open market count with `open`.
    await db.update(markets).set({ status: 'resolved', resolvedAt: new Date() }).where(eq(markets.id, pnp.id));
    expect((await api('GET', '/tags?open=true')).body.items).toEqual([
      { tag: 'number theory', problems: 2 },
      { tag: 'millennium problem', problems: 1 },
    ]);
  });
});

describe('the home page’s sections', () => {
  it('lists each problem in one section only: held beats followed beats all', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const lean = await makeVerifier();
    // Held: bob holds the later of its two markets. Followed and held: the same problem.
    const heldLater = await market(alice.account.id, lean.id, 'Held', 60);
    await sibling(heldLater, alice.account.id, 10);
    // Followed only, with two markets.
    const followed = await market(alice.account.id, lean.id, 'Followed', 20);
    await sibling(followed, alice.account.id, 40);
    // Neither.
    await market(alice.account.id, lean.id, 'Other');

    await api('PUT', `/problems/${heldLater.problemId}/follow`, { token: bob.token });
    await api('PUT', `/problems/${followed.problemId}/follow`, { token: bob.token });
    const fill = await api('POST', `/markets/${heldLater.id}/orders`, {
      token: bob.token,
      body: { outcome: 'yes', sharesMicro: '1000000', maxCostMicro: '1000000' },
    });
    expect(fill.status).toBe(201);

    const me = bob.account.id;
    // As `app/page.tsx` asks for them.
    const positions = { status: 'open' as const, heldBy: me };
    const following = { status: 'open' as const, followedBy: me, exceptHeldBy: me, grouped: true };
    const all = { status: 'open' as const, exceptHeldBy: me, exceptFollowedBy: me, grouped: true };

    const held = (await listMarkets({ ...positions, limit: 10 }, db)).items;
    expect(held.map((m) => m.id)).toEqual([heldLater.id]);
    // The held problem's other market is not listed under Following, and Following has one row per problem.
    expect(titles((await listMarkets({ ...following, limit: 10 }, db)).items)).toEqual(['Followed']);
    expect(await countMarkets(following, db)).toBe(1);
    expect(titles((await listMarkets({ ...all, limit: 10 }, db)).items)).toEqual(['Other']);
    expect(await countMarkets(all, db)).toBe(1);

    // Through the API, the same: `held=false` with `grouped` leaves out the whole problem.
    const api1 = await api('GET', '/markets?held=false&grouped=true', { token: bob.token });
    expect(titles(api1.body.items)).toEqual(['Followed', 'Other']);
    // Ungrouped, `held=false` is per market, as before.
    const api2 = await api('GET', '/markets?held=false', { token: bob.token });
    expect(titles(api2.body.items)).toEqual(['Followed', 'Followed', 'Held', 'Other']);
  });
});
