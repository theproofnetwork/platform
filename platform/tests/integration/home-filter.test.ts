/**
 * Issue #336: what the home page's filter bar asks the list for. `homeQuery` reads the address, `mainListFilter`
 * turns it into the list's filter, `listMarkets` answers: against a real Postgres, as the page does.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges } from '@/db/schema';
import { createMarket, resolve } from '@/server/engine';
import { homeQuery, mainListFilter } from '@/server/home-list';
import { listMarkets } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, makeChallenge, makeVerifier, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

const DAY = 86_400_000;

async function market(creatorId: string, verifierId: string, title: string) {
  const challenge = await makeChallenge(title.toLowerCase().replace(/[^a-z0-9]+/g, '-'), verifierId);
  await db.update(challenges).set({ title }).where(eq(challenges.id, challenge.id));
  return createMarket({ challengeId: challenge.id, verifierId, creatorId, dueAt: new Date(Date.now() + 30 * DAY) }, db);
}

async function homeList(sp: Record<string, string | string[]>) {
  const { filter } = await mainListFilter(homeQuery(sp), undefined, false, new Headers());
  const page = await listMarkets({ ...filter, summary: true, limit: 50 });
  return page.items.map((m) => m.challenge.title);
}

async function field() {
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
  return { alice, riemann, pnp, collatz };
}

describe('the home page’s filter bar (#336)', () => {
  it('F-336-AC9: ?tag= lists the problems with that tag, alone or with the words typed', async () => {
    await field();
    expect((await homeList({ tag: 'number theory' })).sort()).toEqual(['Collatz conjecture', 'Riemann hypothesis']);
    // The tag in its own spelling, as the filter bar's link has it.
    expect((await homeList({ tag: 'Number-Theory' })).sort()).toEqual(['Collatz conjecture', 'Riemann hypothesis']);
    expect(await homeList({ tag: 'number theory', q: 'riemann' })).toEqual(['Riemann hypothesis']);
    expect(await homeList({ tag: 'no such tag' })).toEqual([]);
    // Not a tag: no filter, rather than an empty page.
    expect(await homeList({ tag: '<b>' })).toHaveLength(3);
  });

  it('F-336-AC9: the tag and the status are both filters: markets that are open, not resolved', async () => {
    await field();
    expect(await homeList({ tag: 'number theory', status: 'resolved' })).toEqual([]);
    expect((await homeList({ tag: 'millennium problem', status: 'open' })).sort()).toEqual([
      'P versus NP',
      'Riemann hypothesis',
    ]);
  });

  it('F-28, F-336-AC10: Order by most and least likely follows the YES price, most uncertain the price nearest 50%', async () => {
    const { riemann, collatz } = await field();
    const bob = await personWithToken('bob');
    const buy = async (marketId: string, outcome: 'yes' | 'no', sharesMicro: string) => {
      const res = await api('POST', `/markets/${marketId}/orders`, {
        token: bob.token,
        body: { outcome, sharesMicro, maxCostMicro: '1000000000' },
      });
      expect(res.status).toBe(201);
    };
    await buy(riemann.marketId, 'yes', '9000000');
    await buy(collatz.marketId, 'no', '9000000');
    expect(await homeList({ sort: 'likely' })).toEqual(['Riemann hypothesis', 'P versus NP', 'Collatz conjecture']);
    expect(await homeList({ sort: 'unlikely' })).toEqual(['Collatz conjecture', 'P versus NP', 'Riemann hypothesis']);
    expect((await homeList({ sort: 'uncertain' }))[0]).toBe('P versus NP');
  });
});

describe('the home page’s filters with several values (#336)', () => {
  it('F-336-AC5: several tags are every one of them, or any of them with ?match=any', async () => {
    await field();
    const both = ['millennium problem', 'number theory'];
    expect(await homeList({ tag: both })).toEqual(['Riemann hypothesis']);
    expect((await homeList({ tag: both, match: 'any' })).sort()).toEqual([
      'Collatz conjecture',
      'P versus NP',
      'Riemann hypothesis',
    ]);
    // With words, and with a tag nothing has: every one of them is none, any of them is the rest.
    expect(await homeList({ tag: both, q: 'collatz' })).toEqual([]);
    expect(await homeList({ tag: both, q: 'collatz', match: 'any' })).toEqual(['Collatz conjecture']);
    expect(await homeList({ tag: ['number theory', 'no such tag'] })).toEqual([]);
    expect((await homeList({ tag: ['number theory', 'no such tag'], match: 'any' })).sort()).toEqual([
      'Collatz conjecture',
      'Riemann hypothesis',
    ]);
    // Words with an OR of their own don't take the tag in.
    expect(await homeList({ tag: 'millennium problem', q: 'collatz OR riemann' })).toEqual(['Riemann hypothesis']);
  });

  it('F-336-AC5: several statuses are the markets in any of them', async () => {
    const { collatz } = await field();
    await resolve(collatz.marketId, 'no', null, db);
    // Open is the page's own.
    expect((await homeList({})).sort()).toEqual(['P versus NP', 'Riemann hypothesis']);
    expect(await homeList({ status: 'resolved' })).toEqual(['Collatz conjecture']);
    expect((await homeList({ status: ['open', 'resolved'] })).sort()).toEqual([
      'Collatz conjecture',
      'P versus NP',
      'Riemann hypothesis',
    ]);
    // Closed has nothing yet; with it the others still count.
    expect(await homeList({ status: ['closed', 'resolved'] })).toEqual(['Collatz conjecture']);
    expect(await homeList({ status: 'closed' })).toEqual([]);
    expect(await homeList({ status: ['open', 'all'] })).toHaveLength(3);
  });

  it('F-336-AC5: tags and statuses together: a tag and any of the statuses', async () => {
    const { collatz } = await field();
    await resolve(collatz.marketId, 'no', null, db);
    expect(await homeList({ tag: 'number theory', status: ['open', 'resolved'] })).toHaveLength(2);
    expect(await homeList({ tag: 'number theory', status: 'open' })).toEqual(['Riemann hypothesis']);
    expect(await homeList({ tag: ['number theory', 'millennium problem'], status: ['resolved', 'closed'] })).toEqual(
      [],
    );
  });
});
