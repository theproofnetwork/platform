/**
 * Issue #336: what the home page's filter bar asks the list for. `homeQuery` reads the address, `mainListFilter`
 * turns it into the list's filter, `listMarkets` answers: against a real Postgres, as the page does.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges } from '@/db/schema';
import { createMarket, resolve } from '@/server/engine';
import { homeQuery, mainListFilter, tagFacetFilter } from '@/server/home-list';
import { homeTagOptions } from '@/server/home-tags';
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

/**
 * The Tag list of the bar once tags are chosen (#336): only the tags that can still be chosen with them, each counted
 * under the list's own filter. Six problems, with their tags:
 *   riemann   millennium problem, number theory, analysis   open
 *   pnp       millennium problem, complexity                open
 *   collatz   number theory, dynamics                       open
 *   goldbach  number theory, analysis                       resolved
 *   twins     number theory, primes                         open, and a second market on it, resolved
 *   shapes    geometry                                      open
 */
async function facetField() {
  const base = await field();
  const { alice } = base;
  const lean = await makeVerifier();
  const tag = (id: string, tags: string[]) =>
    api('PUT', `/problems/${id}/tags`, { token: alice.token, body: { tags } });
  await tag(base.riemann.problemId, ['millennium problem', 'number theory', 'analysis']);
  await tag(base.pnp.problemId, ['millennium problem', 'complexity']);
  await tag(base.collatz.problemId, ['number theory', 'dynamics']);
  const goldbach = await market(alice.account.id, lean.id, 'Goldbach conjecture');
  await tag(goldbach.problemId, ['number theory', 'analysis']);
  await resolve(goldbach.marketId, 'yes', null, db);
  const twins = await market(alice.account.id, lean.id, 'Twin prime conjecture');
  await tag(twins.problemId, ['number theory', 'primes']);
  const bounded = await makeChallenge('twin-primes-bounded', lean.id);
  const second = await createMarket(
    {
      problemId: twins.problemId,
      challengeId: bounded.id,
      creatorId: alice.account.id,
      dueAt: new Date(Date.now() + 40 * DAY),
    },
    db,
  );
  await resolve(second.marketId, 'no', null, db);
  const shapes = await market(alice.account.id, lean.id, 'Packing circles');
  await tag(shapes.problemId, ['geometry']);
  return base;
}

/** The Tag list as the bar gets it, each as `tag: count` (no count: `-`), in the order shown. */
async function tagList(sp: Record<string, string | string[]>) {
  return (await homeTagOptions(homeQuery(sp), 500)).map((o) => `${o.value}: ${o.hint ?? '-'}`);
}

describe('the Tag list once tags are chosen (#336)', () => {
  it('F-336-FACETS: with no tag chosen it lists every tag in use with the number of problems that have it, as before', async () => {
    await facetField();
    // Whatever the status and the words: the one count of all problems.
    const all = [
      'number theory: 4',
      'analysis: 2',
      'millennium problem: 2',
      'complexity: 1',
      'dynamics: 1',
      'geometry: 1',
      'primes: 1',
    ];
    expect(await tagList({})).toEqual(all);
    expect(await tagList({ status: 'resolved' })).toEqual(all);
    expect(await tagList({ q: 'riemann' })).toEqual(all);
    expect(tagFacetFilter(homeQuery({}))).toBeNull();
  });

  it('F-336-FACETS: with a tag chosen, only the tags of its problems are listed, each with the problems left by adding it', async () => {
    await facetField();
    // Open, the page's own status: goldbach is resolved and left out; twins counts once, for its two markets.
    expect(await tagList({ tag: 'number theory' })).toEqual([
      'number theory: 3',
      'analysis: 1',
      'dynamics: 1',
      'millennium problem: 1',
      'primes: 1',
    ]);
    // Geometry and complexity have no number theory problem: not offered.
    expect(await tagList({ tag: 'geometry' })).toEqual(['geometry: 1']);
    // Chosen together: the tags of the problems that have both.
    expect(await tagList({ tag: ['number theory', 'millennium problem'] })).toEqual([
      'analysis: 1',
      'millennium problem: 1',
      'number theory: 1',
    ]);
  });

  it('F-336-FACETS: each count is what the list shows after clicking the tag, and a tag not offered leaves nothing', async () => {
    await facetField();
    const cases: Record<string, string | string[]>[] = [
      { tag: 'number theory' },
      { tag: 'number theory', status: 'all' },
      { tag: 'number theory', status: ['open', 'resolved'] },
      { tag: 'analysis', q: 'riemann OR goldbach' },
      { tag: ['number theory', 'analysis'], status: 'resolved' },
    ];
    for (const sp of cases) {
      const chosen = [sp.tag].flat();
      const offered = await homeTagOptions(homeQuery(sp), 500);
      for (const o of offered) {
        const clicked = await homeList({ ...sp, tag: [...new Set([...chosen, o.value])] });
        expect(clicked, `${o.value} under ${JSON.stringify(sp)}`).toHaveLength(Number(o.hint));
      }
      for (const other of ['complexity', 'geometry', 'primes', 'dynamics', 'millennium problem', 'analysis'])
        if (!offered.some((o) => o.value === other))
          expect(await homeList({ ...sp, tag: [...chosen, other] }), `${other} under ${JSON.stringify(sp)}`).toEqual(
            [],
          );
    }
  });

  it('F-336-FACETS: the status and the words narrow the counts as they narrow the list', async () => {
    await facetField();
    // Resolved: goldbach, and twins by its second market.
    expect(await tagList({ tag: 'number theory', status: 'resolved' })).toEqual([
      'number theory: 2',
      'analysis: 1',
      'primes: 1',
    ]);
    expect(await tagList({ tag: 'number theory', status: ['open', 'resolved'] })).toEqual([
      'number theory: 4',
      'analysis: 2',
      'dynamics: 1',
      'millennium problem: 1',
      'primes: 1',
    ]);
    // Words are the list's words: the challenges' titles and descriptions.
    expect(await tagList({ tag: 'number theory', status: 'all', q: 'riemann' })).toEqual([
      'analysis: 1',
      'millennium problem: 1',
      'number theory: 1',
    ]);
    expect(await tagList({ tag: 'number theory', q: 'no such words' })).toEqual(['number theory: 0']);
    // So does the rest of the search syntax.
    expect(await tagList({ tag: 'number theory', status: 'all', q: '-tag:analysis' })).toEqual([
      'number theory: 2',
      'dynamics: 1',
      'primes: 1',
    ]);
  });

  it('F-336-FACETS: a chosen tag stays, with 0, when no problem is left or nobody has it', async () => {
    await facetField();
    // No problem has both: each stays, so it can be taken off again.
    expect(await tagList({ tag: ['geometry', 'number theory'] })).toEqual(['geometry: 0', 'number theory: 0']);
    // An old link names a tag nobody has.
    expect(await tagList({ tag: 'no such tag' })).toEqual(['no such tag: 0']);
    expect(await tagList({ tag: ['number theory', 'no such tag'] })).toEqual(['number theory: 0', 'no such tag: 0']);
  });

  it('F-336-FACETS: "any of them" leaves the list as it was: every tag with its count over all problems', async () => {
    await facetField();
    const all = await tagList({});
    expect(await tagList({ tag: ['number theory', 'millennium problem'], match: 'any' })).toEqual(all);
    expect(await tagList({ tag: ['number theory', 'millennium problem'], match: 'any', status: 'resolved' })).toEqual(
      all,
    );
    // A tag nobody has stays chosen, as it always did, with no count.
    expect(await tagList({ tag: ['number theory', 'no such tag'], match: 'any' })).toEqual(['no such tag: -', ...all]);
    expect(tagFacetFilter(homeQuery({ tag: ['a', 'b'], match: 'any' }))).toBeNull();
  });

  it('F-336-FACETS: the list and the Tag list read one filter', async () => {
    await facetField();
    const cases: Record<string, string | string[]>[] = [
      { tag: 'number theory' },
      { tag: 'number theory', status: ['open', 'resolved'], q: 'riemann' },
    ];
    for (const sp of cases) {
      const h = homeQuery(sp);
      const { filter } = await mainListFilter(h, undefined, false, new Headers());
      expect(tagFacetFilter(h)).toEqual({ status: filter.status, q: filter.q });
    }
  });
});
