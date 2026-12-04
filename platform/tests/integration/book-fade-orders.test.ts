import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { bookFadeEvents, markets } from '@/db/schema';
import { makerState, setMarketFade } from '@/server/book-fade';
import { cancelLimitOrder, placeLimitOrder } from '@/server/limit-orders';
import { checkMoney } from '@/server/money-check';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

/**
 * Issue #219: the fade of the book is wired to the real orders. Placing a limit order that adds depth next to the maker's
 * levels runs the rule in the order's transaction, and cancelling it runs the rule again, so the levels come back.
 * (`book-fade.test.ts` has the rule with a depth it is given; here the depth is the book's own resting orders.)
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const M = 1_000_000n;

describe('the fade follows the resting orders (issue #219)', () => {
  it('F-219-fade-orders: resting orders take levels back, and cancelling them gives them up again', async () => {
    const creator = await makeTrader('fade-creator');
    const maker = await makeTrader('fade-other');
    const m = await makeMarket(creator.id, 'fade-orders', 'fade-orders', 'book');
    // No hold, so the test does not wait half a day; the rest is the default rule.
    await setMarketFade(m.marketId, { rule: { holdMs: 0 } }, creator, db);
    const state = async () => makerState((await db.select().from(markets).where(eq(markets.id, m.marketId)))[0]);
    expect((await state()).state).toBe('whole');

    const place = (outcome: 'yes' | 'no') =>
      placeLimitOrder(
        {
          accountId: maker.id,
          marketId: m.marketId,
          outcome,
          side: 'buy',
          sharesMicro: 400n * M,
          limitLevel: 49,
          idempotencyKey: null,
          via: null,
        },
        db,
      );
    const bid = await place('yes');
    const ask = await place('no');
    expect((await state()).state).toBe('faded');
    expect((await checkMoney(db)).problems).toEqual([]);

    const kinds = async () =>
      (
        await db
          .select()
          .from(bookFadeEvents)
          .where(eq(bookFadeEvents.marketId, m.marketId))
          .orderBy(bookFadeEvents.seq)
      ).map((e) => e.kind);
    expect(await kinds()).toEqual(['out']);

    // The first cancel leaves one side of the book real. The reference price is the mid of the whole book, so it moves off
    // the maker's price (50%) although nobody traded; the faded levels would then be stale, and giving them back at the old
    // state costs b·KL(book ‖ maker) > 0, more than the default rule allows (staleCostMaxPct 0). So the maker re-anchors:
    // a new layer at the reference price, and the stale levels retire. That is the rule working, not a leak.
    await cancelLimitOrder(maker.id, bid.order.id, db);
    expect(await kinds()).toEqual(['out', 'reanchor', 'retire']);
    expect((await state()).state).toBe('layered');
    // The second cancel finds nothing more to bring back: the retired levels are gone, the new layer is whole.
    await cancelLimitOrder(maker.id, ask.order.id, db);
    expect(await kinds()).toEqual(['out', 'reanchor', 'retire']);
    expect((await state()).state).toBe('layered');
    expect((await checkMoney(db)).problems).toEqual([]);
  });
});
