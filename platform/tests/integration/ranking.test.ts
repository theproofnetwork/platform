import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts, orders } from '@/db/schema';
import { coarseStakeMicro } from '@/lib/stake';
import { resolve } from '@/server/engine';
import { ranking } from '@/server/views';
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
    // Never counted: an open market; never listed: a trader without a public profile.
    await buy(bob.token, open.marketId, 'yes', '5000000');
    await buy(quiet.token, won.marketId, 'no', '1000000');
    await comment(bob.token, won.marketId);
    await comment(carol.token, won.marketId);
    await resolve(won.marketId, 'no', null, db);

    const res = await api('GET', '/ranking');
    expect(res.status).toBe(200);
    const items = res.body.items as { rank: number; handle: string; profitMicro: string }[];
    expect(items.map((i) => i.handle)).toEqual(['bob', 'carol']);
    expect(items[0]).toMatchObject({ rank: 1 });
    // Bob: 7 winning shares minus what his order in the resolved market cost (not the open one).
    const [b] = await db.select().from(accounts).where(eq(accounts.handle, 'bob'));
    const bobOrders = await db.select().from(orders).where(eq(orders.accountId, b.id));
    const wonCost = bobOrders.filter((o) => o.marketId === won.marketId).reduce((s, o) => s + o.costMicro, 0n);
    // To two significant figures, as comment stakes are (lib/stake.ts).
    expect(BigInt(items[0].profitMicro)).toBe(coarseStakeMicro(7_000_000n - wonCost));
    expect(BigInt(items[1].profitMicro)).toBeLessThan(0n);
    // Never a balance, an open position, or a count of trades or markets (the user, on #78).
    expect(Object.keys(items[0]).sort()).toEqual([
      'displayName',
      'handle',
      'institution',
      'investedMicro',
      'isBot',
      'official',
      'profitMicro',
      'proofs',
      'rank',
      'roi',
      'url',
      'volumeMicro',
      'winRate',
    ]);
  });

  it('I77-AC2: has ROI, win rate, volume and proofs, and sorts by any of them either way', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    const won = await makeMarket(alice.account.id, 'won', 'Won one');
    const open = await makeMarket(alice.account.id, 'open', 'Still open');
    await buy(bob.token, won.marketId, 'no', '7000000');
    await buy(carol.token, won.marketId, 'yes', '3000000');
    // Carol also trades in a market still trading: none of it counts until it resolves.
    for (let i = 0; i < 3; i++) await buy(carol.token, open.marketId, 'yes', '1000000');
    await comment(bob.token, won.marketId);
    await comment(carol.token, won.marketId);
    await resolve(won.marketId, 'no', null, db);

    const byProfit = (await api('GET', '/ranking')).body;
    expect(byProfit).toMatchObject({ sort: 'profit', order: 'desc' });
    const bob1 = byProfit.items.find((i: { handle: string }) => i.handle === 'bob');
    expect(bob1).toMatchObject({ winRate: 1, proofs: 0 });
    expect(bob1.roi).toBeCloseTo(Number(bob1.profitMicro) / Number(bob1.investedMicro), 1);
    // ROI to two significant figures.
    expect(String(Math.abs(bob1.roi)).replace(/^0\.0*|\./g, '').length).toBeLessThanOrEqual(2);
    // Carol's trades in the market still trading don't count: they could be matched against the tape.
    const carol1 = byProfit.items.find((i: { handle: string }) => i.handle === 'carol');
    expect(carol1).toMatchObject({ winRate: 0 });
    // Her volume is her one order in the resolved market, rounded: the three open ones are left out.
    expect(BigInt(carol1.volumeMicro)).toBe(BigInt(carol1.investedMicro));
    expect((await api('GET', '/ranking?sort=trades')).status).toBe(400);

    // Ties go by handle; the order turns them round.
    const byWins = (await api('GET', '/ranking?sort=winRate')).body.items;
    expect(byWins.map((i: { handle: string }) => i.handle)).toEqual(['bob', 'carol']);
    expect(byWins[0].rank).toBe(1);
    const fewest = (await api('GET', '/ranking?sort=winRate&order=asc')).body.items;
    expect(fewest.map((i: { handle: string }) => i.handle)).toEqual(['carol', 'bob']);
    expect((await api('GET', '/ranking?sort=balance')).status).toBe(400);
  });

  it('#78: the viewer sees its own row, listed or not, ranked where it would be, past the cut too', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    const quiet = await personWithToken('quiet');
    const idle = await personWithToken('idle');
    const won = await makeMarket(alice.account.id, 'won', 'Won one');
    await buy(bob.token, won.marketId, 'no', '7000000');
    await buy(quiet.token, won.marketId, 'no', '2000000');
    await buy(carol.token, won.marketId, 'yes', '3000000');
    await comment(bob.token, won.marketId);
    await comment(carol.token, won.marketId);
    await resolve(won.marketId, 'no', null, db);

    // Quiet has no public activity: only quiet's own view lists it, between bob and carol, and carol stays #2.
    const own = await ranking({ limit: 500, agents: true, viewer: quiet.account.id });
    expect(own.map((r) => [r.handle, r.rank, r.listed])).toEqual([
      ['bob', 1, true],
      ['quiet', 2, false],
      ['carol', 2, true],
    ]);
    expect((await ranking({ limit: 500, agents: true })).map((r) => r.handle)).toEqual(['bob', 'carol']);
    // Past the cut: still there.
    const cut = await ranking({ limit: 1, agents: true, viewer: carol.account.id });
    expect(cut.map((r) => [r.handle, r.rank, r.listed])).toEqual([
      ['bob', 1, true],
      ['carol', 2, true],
    ]);
    // Never traded: a row of nothing, where a profit of 0 sorts (above carol's loss).
    const fresh = await ranking({ limit: 500, agents: true, viewer: idle.account.id });
    expect(fresh.map((r) => [r.handle, r.rank, r.listed])).toEqual([
      ['bob', 1, true],
      ['idle', 2, false],
      ['carol', 2, true],
    ]);
    expect(fresh[1]).toMatchObject({ profitMicro: 0n, proofs: 0 });
    // The API has no viewer and no such field.
    const res = await api('GET', '/ranking', { token: quiet.token });
    expect(res.body.items.map((i: { handle: string }) => i.handle)).toEqual(['bob', 'carol']);
    expect(res.body.items[0]).not.toHaveProperty('listed');
  });
});
