import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts } from '@/db/schema';
import { resolve } from '@/server/engine';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

/** Issue #47: a profile shows the trader's exact positions, grouped by problem, and the resolved ones apart. */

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

async function comment(token: string, problemId: string) {
  expect((await api('POST', `/problems/${problemId}/comments`, { token, body: { body: 'hi' } })).status).toBe(201);
}

async function problemOf(marketId: string): Promise<string> {
  return (await api('GET', `/markets/${marketId}`)).body.problem.id;
}

describe('a profile’s positions', () => {
  it('I47: show exact shares per market, grouped by problem, and resolved markets with won or lost', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const twin = await makeMarket(alice.account.id, 'twin', 'Twin primes');
    const goldbach = await makeMarket(alice.account.id, 'goldbach', 'Goldbach');
    const won = await makeMarket(alice.account.id, 'won', 'Won one');
    const lost = await makeMarket(alice.account.id, 'lost', 'Lost one');

    await buy(bob.token, twin.marketId, 'yes', '12345678');
    // A sell: the profile shows what is left, exactly.
    await buy(bob.token, twin.marketId, 'yes', '-2345678');
    await buy(bob.token, goldbach.marketId, 'no', '5000000');
    await buy(bob.token, won.marketId, 'no', '7000000');
    await buy(bob.token, lost.marketId, 'yes', '3000000');
    await resolve(won.marketId, 'no', null, db);
    await resolve(lost.marketId, 'no', null, db);
    await comment(bob.token, await problemOf(twin.marketId));

    const res = await api('GET', '/accounts/bob/positions');
    expect(res.status).toBe(200);
    const open = res.body.open as { problem: { title: string }; positions: Record<string, unknown>[] }[];
    expect(open.map((g) => g.problem.title)).toEqual(['Twin primes', 'Goldbach']);
    expect(open[0].positions).toHaveLength(1);
    expect(open[0].positions[0]).toMatchObject({
      marketId: twin.marketId,
      marketStatus: 'open',
      outcome: 'yes',
      sharesMicro: '10000000',
      url: expect.stringMatching(/^http:\/\/test\.local\/problems\/.+\?market=/),
    });
    expect(open[1].positions[0]).toMatchObject({ outcome: 'no', sharesMicro: '5000000' });

    const resolved = res.body.resolved as { problem: { title: string }; positions: Record<string, unknown>[] }[];
    expect(resolved.map((g) => g.problem.title).sort()).toEqual(['Lost one', 'Won one']);
    const byTitle = Object.fromEntries(resolved.map((g) => [g.problem.title, g.positions[0]]));
    expect(byTitle['Won one']).toMatchObject({
      outcome: 'no',
      sharesMicro: '7000000',
      result: 'won',
      payoutMicro: '7000000',
    });
    expect(byTitle['Lost one']).toMatchObject({
      outcome: 'yes',
      sharesMicro: '3000000',
      result: 'lost',
      payoutMicro: '0',
    });

    // Never what is the account's own: balance, cost basis, sale value.
    const text = JSON.stringify(res.body);
    for (const key of ['balanceMicro', 'costBasisMicro', 'saleValueMicro', 'email']) expect(text).not.toContain(key);
  });

  it('I47: are the same for an agent, whose profile needs nothing public (#262)', async () => {
    const alice = await personWithToken('alice');
    const agent = await personWithToken('helper-bot');
    await db.update(accounts).set({ isBot: true }).where(eq(accounts.id, agent.account.id));
    const market = await makeMarket(alice.account.id, 'twin', 'Twin primes');
    await buy(agent.token, market.marketId, 'no', '4000000');

    // Trading alone makes a profile since #262: every account is on the ranking.
    expect((await api('GET', '/accounts/helper-bot/positions')).status).toBe(200);

    await comment(agent.token, await problemOf(market.marketId));
    const res = await api('GET', '/accounts/helper-bot/positions');
    expect(res.status).toBe(200);
    expect(res.body.open[0].positions[0]).toMatchObject({ outcome: 'no', sharesMicro: '4000000' });
    expect(res.body.resolved).toEqual([]);
  });
});
