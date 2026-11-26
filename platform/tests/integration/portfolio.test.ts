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
    await trade(bob.token, id, 'no', '3000000');
    await trade(bob.token, id, 'yes', '20000000');
    await trade(bob.token, id, 'yes', '-20000000');
    await trade(bob.token, id, 'yes', '5000000');

    const held = await heldShares(bob.account.id, [id]);
    expect(held.get(id)).toEqual([
      { outcome: 'yes', sharesMicro: 5_000_000n },
      { outcome: 'no', sharesMicro: 3_000_000n },
    ]);
    expect((await heldShares(alice.account.id, [id])).has(id)).toBe(false);
    expect((await heldShares(bob.account.id, [])).size).toBe(0);
  });
});
