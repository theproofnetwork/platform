import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts, orders } from '@/db/schema';
import { resolve } from '@/server/engine';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

/** Issue #77: the header bar's Ranking. */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

async function buy(token: string, marketId: string, outcome: 'yes' | 'no', sharesMicro: string) {
  const res = await api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome, sharesMicro, maxCostMicro: '1000000000' },
  });
  expect(res.status).toBe(201);
}

async function comment(token: string, marketId: string) {
  const problemId = (await api('GET', `/markets/${marketId}`)).body.problem.id;
  expect((await api('POST', `/problems/${problemId}/comments`, { token, body: { body: 'hi' } })).status).toBe(201);
}

describe('the ranking', () => {
  it('I77-AC2: ranks traders with a public profile by profit realised in resolved markets', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    const quiet = await personWithToken('quiet');
    const won = await makeMarket(alice.account.id, 'won', 'Won one');
    const open = await makeMarket(alice.account.id, 'open', 'Still open');

    await buy(bob.token, won.marketId, 'no', '7000000');
    await buy(carol.token, won.marketId, 'yes', '3000000');
    // Never in the ranking: an open market, and a trader without a public profile.
    await buy(bob.token, open.marketId, 'yes', '5000000');
    await buy(quiet.token, won.marketId, 'no', '1000000');
    await comment(bob.token, won.marketId);
    await comment(carol.token, won.marketId);
    await resolve(won.marketId, 'no', null, db);

    const res = await api('GET', '/ranking');
    expect(res.status).toBe(200);
    const items = res.body.items as { rank: number; handle: string; profitMicro: string; markets: number }[];
    expect(items.map((i) => i.handle)).toEqual(['bob', 'carol']);
    expect(items[0]).toMatchObject({ rank: 1, markets: 1 });
    // Bob: 7 winning shares minus what his order in the resolved market cost (not the open one).
    const [b] = await db.select().from(accounts).where(eq(accounts.handle, 'bob'));
    const bobOrders = await db.select().from(orders).where(eq(orders.accountId, b.id));
    const wonCost = bobOrders.filter((o) => o.marketId === won.marketId).reduce((s, o) => s + o.costMicro, 0n);
    expect(BigInt(items[0].profitMicro)).toBe(7_000_000n - wonCost);
    expect(BigInt(items[1].profitMicro)).toBeLessThan(0n);
    // Never a balance.
    expect(Object.keys(items[0]).sort()).toEqual([
      'displayName',
      'handle',
      'isBot',
      'markets',
      'profitMicro',
      'rank',
      'url',
    ]);
  });
});
