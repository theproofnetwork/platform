import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, personWithToken } from './api-client';
import { closePool, makeChallenge, makeVerifier, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const IN_30_DAYS = () => new Date(Date.now() + 30 * 86_400_000).toISOString();

/** Quotes an order on the live board and sends it with that quote as its bound. */
async function trade(token: string, marketId: string, outcome: 'yes' | 'no', sharesMicro: string) {
  const quote = await api('POST', `/markets/${marketId}/quote`, { body: { outcome, sharesMicro } });
  expect(quote.status).toBe(200);
  const fill = await api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome, sharesMicro, maxCostMicro: quote.body.costMicro },
  });
  expect(fill.status).toBe(201);
  return BigInt(fill.body.costMicro);
}

describe('the portfolio, as /me/positions and /me/orders report it', () => {
  it('keeps a position’s cost basis by average cost through a partial sell', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await makeVerifier('lean');
    const challenge = await makeChallenge('two-plus-two');
    const created = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: challenge.slug, verifier: 'lean', dueAt: IN_30_DAYS() },
    });
    const id = created.body.id;

    const first = await trade(bob.token, id, 'yes', '20000000');
    const second = await trade(bob.token, id, 'yes', '20000000');
    let [p] = (await api('GET', '/me/positions', { token: bob.token })).body.items;
    expect(p.costBasisMicro).toBe((first + second).toString());

    // Selling a quarter removes a quarter of the basis: the rest keeps its average price.
    await trade(bob.token, id, 'yes', '-10000000');
    [p] = (await api('GET', '/me/positions', { token: bob.token })).body.items;
    expect(p.sharesMicro).toBe('30000000');
    expect(p.costBasisMicro).toBe((first + second - ((first + second) * 10n) / 40n).toString());
    expect(p.problemTitle).toBeTruthy();
  });

  it('names the problem and market of every trade, newest first, signed', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await makeVerifier('lean');
    const challenge = await makeChallenge('two-plus-two');
    const created = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: challenge.slug, verifier: 'lean', dueAt: IN_30_DAYS() },
    });
    await trade(bob.token, created.body.id, 'no', '20000000');
    await trade(bob.token, created.body.id, 'no', '-5000000');

    const { items } = (await api('GET', '/me/orders', { token: bob.token })).body;
    expect(items.map((o: { sharesMicro: string }) => o.sharesMicro)).toEqual(['-5000000', '20000000']);
    expect(BigInt(items[0].costMicro)).toBeLessThan(0n);
    for (const o of items) {
      expect(o.marketLabel).toBe(created.body.label);
      expect(o.problemSlug).toBeTruthy();
      expect(o.problemTitle).toBeTruthy();
    }
  });
});

describe('My positions on the home page', () => {
  it('I48: shows how many shares of each outcome are held', async () => {
    const { heldShares } = await import('@/server/views');
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await makeVerifier('lean');
    const challenge = await makeChallenge('two-plus-two');
    const created = await api('POST', '/markets', {
      token: alice.token,
      body: { challenge: challenge.slug, verifier: 'lean', dueAt: IN_30_DAYS() },
    });
    const id = created.body.id;
    const problemId = created.body.problem.id;
    await trade(bob.token, id, 'yes', '20000000');
    await trade(bob.token, id, 'yes', '-20000000');
    await trade(bob.token, id, 'yes', '5000000');
    // The NO that follows closes 3 of the 5 YES at once (#218): a market is held on one side only.
    await trade(bob.token, id, 'no', '3000000');

    const held = await heldShares(bob.account.id, [problemId]);
    expect(held.get(problemId)?.map((h) => [h.outcome, h.sharesMicro])).toEqual([['yes', 2_000_000n]]);
    expect((await heldShares(alice.account.id, [problemId])).has(problemId)).toBe(false);
    expect((await heldShares(bob.account.id, [])).size).toBe(0);
  });

  it('I59: one row per problem, naming each market held on it by its label', async () => {
    const { countMarkets, heldShares, listMarkets } = await import('@/server/views');
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await makeVerifier('lean');
    const challenge = await makeChallenge('two-plus-two');
    const open = (days: number) =>
      api('POST', '/markets', {
        token: alice.token,
        body: {
          challenge: challenge.slug,
          verifier: 'lean',
          dueAt: new Date(Date.now() + days * 86_400_000).toISOString(),
        },
      });
    const later = (await open(60)).body;
    const sooner = (await open(30)).body;
    expect(later.problem.id).toBe(sooner.problem.id);
    await trade(bob.token, later.id, 'yes', '10000000');
    await trade(bob.token, sooner.id, 'no', '4000000');

    const filter = { status: 'open' as const, heldBy: bob.account.id, grouped: true };
    const { items } = await listMarkets({ ...filter, limit: 10 });
    expect(items.map((m) => m.id)).toEqual([sooner.id]);
    expect(await countMarkets(filter)).toBe(1);

    const held = (await heldShares(bob.account.id, [sooner.problem.id], 'open')).get(sooner.problem.id);
    // The next deadline first, each named as comments name it.
    expect(held).toEqual([
      { marketId: sooner.id, marketSlug: sooner.slug, market: sooner.label, outcome: 'no', sharesMicro: 4_000_000n },
      { marketId: later.id, marketSlug: later.slug, market: later.label, outcome: 'yes', sharesMicro: 10_000_000n },
    ]);
    expect(sooner.label).toMatch(/^by \d+ \w+ \d{4}$/);
    // The status filter applies to the holdings too.
    expect((await heldShares(bob.account.id, [sooner.problem.id], 'resolved')).size).toBe(0);
  });
});
