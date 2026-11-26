import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { challenges } from '@/db/schema';
import { createMarket, resolve } from '@/server/engine';
import { createProblem } from '@/server/problems';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeVerifier, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const DAY = 86_400_000;
/** Midday UTC, `days` from now, so its label's date is the same in every time zone the test runs in. */
const dueIn = (days: number) => {
  const d = new Date(Date.now() + days * DAY);
  d.setUTCHours(12, 0, 0, 0);
  return d;
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const label = (d: Date) => `by ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

/** A challenge titled `title`, and two markets on it due in 400 and 40 days. */
async function twoDueDates(creatorId: string, title = 'Twin prime conjecture') {
  const lean = await makeVerifier();
  const challenge = await makeChallenge('twin-primes', lean.id);
  await db.update(challenges).set({ title }).where(eq(challenges.id, challenge.id));
  const later = dueIn(400);
  const sooner = dueIn(40);
  const a = await createMarket({ challengeId: challenge.id, creatorId, dueAt: later }, db);
  const b = await createMarket({ challengeId: challenge.id, creatorId, dueAt: sooner }, db);
  return { challenge, lean, later: { ...a, dueAt: later }, sooner: { ...b, dueAt: sooner } };
}

describe('problems', () => {
  it('group the markets on a challenge, soonest due first, each with its label and question', async () => {
    const alice = await personWithToken('alice');
    const { later, sooner } = await twoDueDates(alice.account.id);
    expect(later.problemId).toBe(sooner.problemId);

    const res = await api('GET', '/problems/twin-primes');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: later.problemId,
      slug: 'twin-primes',
      title: 'Twin prime conjecture',
      question: 'Twin prime conjecture solved by …?',
    });
    expect(res.body.markets.map((m: { id: string }) => m.id)).toEqual([sooner.marketId, later.marketId]);
    expect(res.body.markets[0]).toMatchObject({
      kind: 'solved_by',
      problem: { id: later.problemId, slug: 'twin-primes', title: 'Twin prime conjecture' },
      label: label(sooner.dueAt),
      question: `Twin prime conjecture solved by ${label(sooner.dueAt).slice(3)}?`,
    });
    expect((await api('GET', `/problems/${later.problemId}`)).body.slug).toBe('twin-primes');
    expect((await api('GET', '/problems/nope')).status).toBe(404);
    // `problem` lists one problem's markets.
    expect((await api('GET', `/markets?status=all&problem=${later.problemId}`)).body.items).toHaveLength(2);
  });

  it('can take a market on another challenge, named at creation', async () => {
    const alice = await personWithToken('alice');
    const { lean } = await twoDueDates(alice.account.id);
    const problem = await createProblem({ title: 'Primes in gaps', createdBy: alice.account.id }, db);
    const other = await makeChallenge('bounded-gaps', lean.id);
    const created = await createMarket(
      { problemId: problem.id, challengeId: other.id, creatorId: alice.account.id, dueAt: dueIn(90) },
      db,
    );
    expect(created.problemId).toBe(problem.id);
    const res = await api('GET', `/problems/${problem.slug}`);
    expect(res.body.markets.map((m: { id: string }) => m.id)).toEqual([created.marketId]);
    expect(res.body.markets[0].problem.title).toBe('Primes in gaps');
  });

  it('carry the discussion: comments show the author’s position in each market, by label', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const { later, sooner } = await twoDueDates(alice.account.id);
    for (const [market, outcome] of [
      [later, 'yes'],
      [sooner, 'no'],
    ] as const) {
      const fill = await api('POST', `/markets/${market.marketId}/orders`, {
        token: bob.token,
        body: { outcome, sharesMicro: '5000000', maxCostMicro: '100000000' },
      });
      expect(fill.status).toBe(201);
    }

    const posted = await api('POST', `/problems/${later.problemId}/comments`, {
      token: bob.token,
      body: { body: 'Not this year, eventually.' },
    });
    expect(posted.status).toBe(201);
    expect(posted.body.author.stake).toEqual([
      { marketId: sooner.marketId, market: label(sooner.dueAt), outcome: 'no', sharesMicro: '5000000' },
      { marketId: later.marketId, market: label(later.dueAt), outcome: 'yes', sharesMicro: '5000000' },
    ]);

    // A market resolving leaves the discussion where it was.
    await resolve(sooner.marketId, 'no', null, db);
    const list = await api('GET', `/problems/twin-primes/comments`);
    expect(list.body.total).toBe(1);
    expect(list.body.comments[0].body).toBe('Not this year, eventually.');
  });

  it('are what is followed: following one lists every market on it', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const { later, sooner } = await twoDueDates(alice.account.id);
    const put = await api('PUT', `/problems/twin-primes/follow`, { token: bob.token });
    expect(put.body).toEqual({ problemId: later.problemId, following: true });
    const followed = await api('GET', '/markets?status=all&following=true', { token: bob.token });
    expect(followed.body.items.map((m: { id: string }) => m.id).sort()).toEqual(
      [later.marketId, sooner.marketId].sort(),
    );
  });
});
