import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { bookFadeEvents, markets } from '@/db/schema';
import { setMarketFade } from '@/server/book-fade';
import { trade } from '@/server/engine';
import { cancelLimitOrder, placeLimitOrder } from '@/server/limit-orders';
import { checkMoney } from '@/server/money-check';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

/**
 * Issue #219: where the market maker comes back after a fade must not be a price that a 0.01-share order can set. The
 * attack: rest enough on both sides for the maker to pull every level, place a dust order far from the price, then
 * cancel the real orders. The maker comes back, finds its old levels on the wrong side of the dust and starts a fresh
 * layer there, with all the collateral it has left; buying from that layer at the dust's price is nearly free.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const M = 1_000_000n;

describe('the fade comes back at a price dust cannot set (issue #219)', () => {
  it('F-219-fade-anchor: a dust order far from the price does not move where the maker re-quotes', async () => {
    const creator = await makeTrader('anchor-creator');
    const whale = await makeTrader('anchor-whale');
    const dust = await makeTrader('anchor-dust');
    const buyer = await makeTrader('anchor-buyer');
    const m = await makeMarket(creator.id, 'fade-anchor', 'fade-anchor', 'book');
    // No hold for the way out, so the test does not wait half a day: the hold only delays step 1, the attack is the same.
    await setMarketFade(m.marketId, { rule: { holdMs: 0 } }, creator, db);
    const order = (accountId: string, outcome: 'yes' | 'no', sharesMicro: bigint, limitLevel: number) =>
      placeLimitOrder(
        {
          accountId,
          marketId: m.marketId,
          outcome,
          side: 'buy',
          sharesMicro,
          limitLevel,
          idempotencyKey: null,
          via: null,
        },
        db,
      );

    // 1. Real depth on both sides around 50%: the maker pulls every level.
    await order(whale.id, 'yes', 400n * M, 49);
    const ask = await order(whale.id, 'no', 400n * M, 49);
    // 2. A 0.01-share YES ask at 98% (a NO bid at 2%), from another account.
    await order(dust.id, 'no', 10_000n, 2);
    // 3. The real asks go: the maker's asks come back, and the price they come back at is the question.
    await cancelLimitOrder(whale.id, ask.order.id, db);

    const events = await db.select().from(bookFadeEvents).where(eq(bookFadeEvents.marketId, m.marketId));
    const anchors = events.filter((e) => e.kind === 'reanchor').map((e) => e.layer?.anchorTicks);
    // Nobody traded: the market's price is still about 50%, and so must be any fresh layer.
    for (const at of anchors) expect(Math.abs(Number(at) - 50)).toBeLessThanOrEqual(2);

    // And NO costs what it did: about 50%, not the 25% a layer anchored by the dust would ask.
    const [row] = await db.select().from(markets).where(eq(markets.id, m.marketId));
    const fill = await trade(buyer.id, m.marketId, m.no, 10n * M, 10n ** 15n, null, db);
    expect(Number(fill.costMicro) / 10e6).toBeGreaterThan(0.45);
    expect(row.status).toBe('open');
    expect((await checkMoney(db)).problems).toEqual([]);
  });
});
