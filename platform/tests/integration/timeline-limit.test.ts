import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getMaker } from '@/server/makers';
import { bookOf } from '@/server/limit-orders';
import { checkMoney } from '@/server/money-check';
import { markets, restingOrders } from '@/db/schema';
import { orderForBelief, planOrders, requestOf, touchOf, type BeliefOrder } from '@/lib/timeline-limit';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * Issue #219: "Estimate the timeline" from the Limit tab places its orders through `POST /markets/{id}/limit-orders`,
 * good till cancelled and not post-only, each with an idempotency key. Against a real book: a belief above the ask
 * fills now and rests the rest, the same key twice is one order, and an LMSR
 * market of the same problem takes none.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const M = 1_000_000;

/** The touch of a market's book as the page reads it (`GET /markets/{id}/book`). */
async function touch(marketId: string) {
  const res = await api('GET', `/markets/${marketId}/book`);
  expect(res.status).toBe(200);
  return touchOf(res.body);
}

describe('F-219-timeline-limit-place: the Limit tab’s beliefs placed as limit orders', () => {
  it('above the ask fills now and rests at the belief; the same key again is the same order; money holds', async () => {
    const creator = await makeTrader('creator', 5_000n * 1_000_000n);
    const m = await makeMarket(creator.id, 'tl-limit', 'tl-limit', 'book');
    const { account, token } = await personWithToken('believer');
    const before = await totalBalance();

    const t = await touch(m.marketId);
    expect(t).toEqual({ bid: 49, ask: 51 });
    const plan = orderForBelief(0.6, t, 30 * M) as { order: BeliefOrder };
    expect(plan.order).toMatchObject({ outcome: 'yes', limitLevel: 60 });

    const path = `/markets/${m.marketId}/limit-orders`;
    const body = { ...requestOf(plan.order), idempotencyKey: 'timeline-key-1' };
    const first = await api('POST', path, { token, body });
    expect(first.status).toBe(201);
    // It crossed the maker's levels from 51% up to the limit, and what it did not fill rests at 60%.
    expect(BigInt(first.body.fill.sharesMicro)).toBeGreaterThan(0n);
    expect(first.body.order.limitLevel).toBe(60);

    const again = await api('POST', path, { token, body });
    expect(again.status).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(again.body.order.id).toBe(first.body.order.id);
    const rows = await db.select().from(restingOrders).where(eq(restingOrders.accountId, account.id));
    expect(rows.length).toBeLessThanOrEqual(1);

    // The book moved: the maker sold its asks up to the belief.
    const after = await touch(m.marketId);
    expect(after.ask).toBeGreaterThan(t.ask!);

    expect(await totalBalance()).toBe(before);
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('a mixed problem: the book market gets its order, the LMSR market none, and its API refuses one', async () => {
    const creator = await makeTrader('creator2', 5_000n * 1_000_000n);
    const book = await makeMarket(creator.id, 'tl-mixed-book', 'tl-mixed-book', 'book');
    const lmsr = await makeMarket(creator.id, 'tl-mixed-lmsr', 'tl-mixed-lmsr', 'lmsr');
    const { token } = await personWithToken('mixed');
    const views = await Promise.all(
      [book, lmsr].map(async (x) => {
        const [row] = await db.select().from(markets).where(eq(markets.id, x.marketId));
        return { id: x.marketId, hasBook: (await bookOf(db, row, null)).hasBook };
      }),
    );
    expect(views.map((v) => v.hasBook)).toEqual([true, false]);
    expect(getMaker('lmsr').levels).toBeUndefined();
    const beliefs = new Map([
      [book.marketId, { q: 0.3, amountMicro: 14 * M }],
      [lmsr.marketId, { q: 0.3, amountMicro: 14 * M }],
    ]);
    const plan = planOrders(views, beliefs, new Map([[book.marketId, await touch(book.marketId)]]));
    expect(plan.left).toBe(1);
    expect(plan.rows).toHaveLength(1);
    const order = (plan.rows[0].plan as { order: BeliefOrder }).order;
    expect(order).toMatchObject({ outcome: 'no', limitLevel: 70 });
    const placed = await api('POST', `/markets/${book.marketId}/limit-orders`, {
      token,
      body: { ...requestOf(order), idempotencyKey: 'mixed-1' },
    });
    expect(placed.status).toBe(201);
    // What the page leaves out, the server would refuse too.
    const refused = await api('POST', `/markets/${lmsr.marketId}/limit-orders`, {
      token,
      body: { ...requestOf(order), idempotencyKey: 'mixed-2' },
    });
    expect(refused.body.error.code).toBe('limit_orders_unsupported');
  });
});
