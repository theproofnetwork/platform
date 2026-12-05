import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { orders, restingOrders, settings } from '@/db/schema';
import { yesTicks } from '@/lib/matching';
import { timelineOrderFor } from '@/lib/timeline-ticket';
import { TRADE_FEE_BPS_KEY } from '@/server/settings';
import { previewTimelineOrder } from '@/server/timeline-preview';
import { api, personWithToken } from './api-client';
import { balanceOf, closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

afterAll(closePool);
beforeEach(resetDatabase, 60_000);

const quantity = '10000000';
type SizeQuote = { costMicro: string; feeMicro: string };
const total = (quote: SizeQuote) => (BigInt(quote.costMicro) + BigInt(quote.feeMicro)).toString();

describe('timeline order tickets', () => {
  for (const maker of ['lmsr', 'book']) {
    it(`refuses an increased fee and then fills the entire refreshed ${maker} ticket once`, async () => {
      const creator = await makeTrader('creator');
      const trader = await personWithToken('trader', ['read', 'trade']);
      const market = await makeMarket(creator.id, 'ticket-fees', 'Ticket fees', maker);
      const path = `/markets/${market.marketId}`;
      const token = trader.token;
      const request = { kind: 'market', outcome: 'yes', sharesMicro: quantity };
      const preview = await api('POST', `${path}/order-preview`, { token, body: request });
      expect(preview.status).toBe(200);
      expect(preview.body).toMatchObject({ filledMicro: quantity, restingMicro: '0', feeMicro: '0' });
      await db.update(settings).set({ value: 500 }).where(eq(settings.key, TRADE_FEE_BPS_KEY));
      const body = {
        outcome: 'yes',
        sharesMicro: quantity,
        maxCostMicro: total(preview.body),
        maxTotalMicro: total(preview.body),
        idempotencyKey: 'timeline-confirm-test',
      };
      const before = await balanceOf(trader.account.id);
      const refused = await api('POST', `${path}/orders`, { token, body });
      expect(refused.body.error.code).toBe('slippage_exceeded');
      expect(await balanceOf(trader.account.id)).toBe(before);
      expect(await db.select().from(orders).where(eq(orders.accountId, trader.account.id))).toHaveLength(0);
      expect(await db.select().from(restingOrders).where(eq(restingOrders.accountId, trader.account.id))).toHaveLength(
        0,
      );

      const refreshed = await api('POST', `${path}/order-preview`, { token, body: request });
      expect(refreshed.status).toBe(200);
      const bound = total(refreshed.body);
      const updated = { token, body: { ...body, maxCostMicro: bound, maxTotalMicro: bound } };
      const fill = await api('POST', `${path}/orders`, updated);
      expect(fill.status).toBe(201);
      expect(fill.body.sharesMicro).toBe(quantity);
      expect(total(fill.body)).toBe(bound);
      expect((await api('POST', `${path}/orders`, updated)).body.orderId).toBe(fill.body.orderId);
      expect(await db.select().from(orders).where(eq(orders.accountId, trader.account.id))).toHaveLength(1);
    });
  }

  it('previews a resting bid independently of belief, and shows the split when a limit can cross', async () => {
    const creator = await makeTrader('creator');
    const trader = await personWithToken('trader', ['read', 'trade']);
    const market = await makeMarket(creator.id, 'ticket-limits', 'Ticket limits', 'book');
    const path = `/markets/${market.marketId}`;
    const token = trader.token;
    const snapshot = await api('GET', `${path}/order-preview`, { token });
    expect(snapshot.status).toBe(200);
    expect(snapshot.headers.get('Cache-Control')).toBe('no-store');
    expect(snapshot.body).toMatchObject({
      balanceMicro: (await balanceOf(trader.account.id)).toString(),
      held: { yes: '0', no: '0' },
      book: { hasBook: true },
    });
    const unauthenticated = await api('GET', `${path}/order-preview`);
    expect(unauthenticated.body).toMatchObject({ balanceMicro: null, held: null, free: null });
    const belief = await api('POST', `${path}/order-preview`, { token, body: { kind: 'belief', belief: 0.5 } });
    expect(belief.status).toBe(200);
    expect(belief.body.filledMicro).toBe('0');
    const order = { outcome: 'yes', side: 'buy', sharesMicro: quantity, limitLevel: 50 };
    const resting = await api('POST', `${path}/order-preview`, { token, body: { ...order, kind: 'limit' } });
    expect(resting.status).toBe(200);
    expect(resting.body).toMatchObject({ filledMicro: '0', restingMicro: quantity, escrowMicro: '5000000' });
    expect(await db.select().from(restingOrders).where(eq(restingOrders.accountId, trader.account.id))).toHaveLength(0);

    const split = await api('POST', `${path}/order-preview`, {
      token,
      body: { ...order, limitLevel: 51, kind: 'limit' },
    });
    expect(split.status).toBe(200);
    expect(BigInt(split.body.filledMicro)).toBeGreaterThan(0n);
    expect(BigInt(split.body.restingMicro)).toBeGreaterThan(0n);
    expect(BigInt(split.body.filledMicro) + BigInt(split.body.restingMicro)).toBe(BigInt(quantity));

    const placed = await api('POST', `${path}/limit-orders`, { token, body: order });
    expect(placed.status).toBe(201);
    expect(placed.body.fill).toBeNull();
    expect(placed.body.order).toMatchObject({ remainingMicro: quantity, escrowMicro: '5000000', status: 'open' });

    const ask = timelineOrderFor('ask', BigInt(quantity), snapshot.body.free);
    const placedAsk = await api('POST', `${path}/limit-orders`, {
      token,
      body: { ...ask, sharesMicro: quantity, limitLevel: yesTicks(ask.outcome, 62) },
    });
    expect(placedAsk.status).toBe(201);
    expect(placedAsk.body.order).toMatchObject({ outcome: 'no', side: 'buy', limitLevel: 38, escrowMicro: '3800000' });
    const depth = await api('GET', `${path}/book`, { token });
    expect(depth.body.asks).toContainEqual(expect.objectContaining({ level: 62, ownMicro: quantity }));
  });

  it('sizes a belief quote within a cap including its fees', async () => {
    const creator = await makeTrader('creator');
    const trader = await personWithToken('trader', ['read', 'trade']);
    const market = await makeMarket(creator.id, 'ticket-cap', 'Ticket cap');
    await db.update(settings).set({ value: 500 }).where(eq(settings.key, TRADE_FEE_BPS_KEY));
    const result = await api('POST', `/markets/${market.marketId}/order-preview`, {
      token: trader.token,
      body: { kind: 'belief', belief: 0.9, capMicro: '1000000' },
    });
    expect(result.status).toBe(200);
    expect(result.body.limitedBy).toContain('cap');
    expect(BigInt(result.body.feeMicro)).toBeGreaterThan(0n);
    expect(BigInt(total(result.body))).toBeLessThanOrEqual(1_000_000n);
    expect(result.body.positionAfter).toEqual({ yes: result.body.filledMicro, no: '0' });

    const traderWithLessCash = await makeTrader('low-balance', 500_000n);
    const balanceLimited = await previewTimelineOrder(market.marketId, traderWithLessCash.id, {
      kind: 'belief',
      belief: 0.9,
    });
    expect(balanceLimited.limitedBy).toContain('balance');
    expect(BigInt(total(balanceLimited))).toBeLessThanOrEqual(500_000n);
  });
});
