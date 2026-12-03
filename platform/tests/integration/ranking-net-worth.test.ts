/** Issue #268: the ranking by net worth, as the navbar counts it, by default. Against a real Postgres. */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts } from '@/db/schema';
import { coarseNearestMicro } from '@/lib/stake';
import { resolve } from '@/server/engine';
import { accountNetWorth } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

async function buy(token: string, marketId: string, outcome: 'yes' | 'no', sharesMicro: string) {
  const res = await api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome, sharesMicro, maxCostMicro: '1000000000' },
  });
  expect(res.status).toBe(201);
}

async function netWorth(handle: string): Promise<bigint> {
  const [a] = await db.select().from(accounts).where(eq(accounts.handle, handle));
  return (await accountNetWorth(a, db)).netWorthMicro;
}

type Item = { rank: number; handle: string; netWorthMicro: string; profitMicro: string };

/** Bob wins a resolved market and holds YES in an open one; carol loses; dave and alice (who opened both) don't trade. */
async function field() {
  const alice = await personWithToken('alice');
  const bob = await personWithToken('bob');
  const carol = await personWithToken('carol');
  await personWithToken('dave');
  const won = await makeMarket(alice.account.id, 'won', 'Won one');
  const open = await makeMarket(alice.account.id, 'open', 'Still open');
  await buy(bob.token, won.marketId, 'no', '7000000');
  await buy(carol.token, won.marketId, 'yes', '3000000');
  await buy(bob.token, open.marketId, 'yes', '5000000');
  await resolve(won.marketId, 'no', null, db);
}

describe('the ranking by net worth (#268)', () => {
  it('F-268-AC1: ranks by net worth by default, the most first; sort=profit still ranks by what was earned', async () => {
    await field();
    const res = await api('GET', '/ranking');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sort: 'netWorth', order: 'desc' });
    const items = res.body.items as Item[];
    const worths = items.map((i) => BigInt(i.netWorthMicro));
    expect(worths).toEqual([...worths].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)));
    expect(items.map((i) => i.rank)).toEqual(items.map((_, n) => n + 1));

    const byProfit = (await api('GET', '/ranking?sort=profit')).body;
    expect(byProfit.sort).toBe('profit');
    const profits = (byProfit.items as Item[]).map((i) => BigInt(i.profitMicro));
    expect(profits).toEqual([...profits].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)));
    // Ascending turns it round.
    const least = (await api('GET', '/ranking?sort=netWorth&order=asc')).body.items as Item[];
    expect(least.map((i) => i.handle)).toEqual(items.map((i) => i.handle).reverse());
  });

  it('F-268-AC2: an account’s net worth is the navbar’s, to two significant figures', async () => {
    await field();
    const items = (await api('GET', '/ranking')).body.items as Item[];
    for (const i of items) expect(BigInt(i.netWorthMicro)).toBe(coarseNearestMicro(await netWorth(i.handle)));
    // Bob's open position counts: his net worth is above his cash.
    const [bob] = await db.select().from(accounts).where(eq(accounts.handle, 'bob'));
    expect(await netWorth('bob')).toBeGreaterThan(bob.balanceMicro);
  });
});
