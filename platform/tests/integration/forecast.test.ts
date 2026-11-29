import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { api, personWithToken } from './api-client';
import { closePool, makeMarket, resetDatabase } from './helpers';

/** Issue #77: a problem's forecast and a market's sampled history, as the cards and plots read them. */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

describe('forecast and history', () => {
  it('I77-AC3: GET /problems/{id}/forecast gives 𝔼 and P(solved by the last due date) from the open markets', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    const m = await makeMarket(alice.account.id, 'twin', 'Twin primes');
    const res0 = await api('GET', `/markets/${m.marketId}`);
    const problemId = res0.body.problem.id as string;
    const buy = await api('POST', `/markets/${m.marketId}/orders`, {
      token: bob.token,
      body: { outcome: 'yes', sharesMicro: '20000000', maxCostMicro: '1000000000' },
    });
    expect(buy.status).toBe(201);

    const res = await api('GET', `/problems/${problemId}/forecast`);
    expect(res.status).toBe(200);
    expect(res.body.markets).toHaveLength(1);
    const yes = res.body.markets[0].yes as number;
    expect(yes).toBeGreaterThan(0.5);
    expect(res.body.solvedByLast).toBeCloseTo(yes, 9);
    // One market: the mass is spread evenly from now to its due date, so 𝔼 is halfway.
    const now = Date.parse(res.body.now);
    const due = Date.parse(res.body.markets[0].dueAt);
    expect(Date.parse(res.body.expectedAt)).toBeCloseTo((now + due) / 2, -3);

    const hist = await api('GET', `/markets/${m.marketId}/history?points=10`);
    expect(hist.status).toBe(200);
    const items = hist.body.items as { yes: number }[];
    expect(items[0].yes).toBeCloseTo(0.5, 9);
    expect(items[items.length - 1].yes).toBeCloseTo(yes, 9);
  });
});
