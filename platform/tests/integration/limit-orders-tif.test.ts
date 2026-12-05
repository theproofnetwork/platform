import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { restingOrders } from '@/db/schema';
import { quote, trade } from '@/server/engine';
import {
  cancelAllLimitOrders,
  cancelLimitOrder,
  getLimitOrder,
  placeLimitOrder,
  type TimeInForce,
} from '@/server/limit-orders';
import { checkMoney } from '@/server/money-check';
import { heldEscrowMicro } from '@/server/resting-orders';
import { api, personWithToken } from './api-client';
import { balanceOf, closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * Issue #219: `timeInForce` (GTC, IOC, FOK), `postOnly`, reading one order, cancelling all, and the held cash. The book
 * is as in `limit-orders.test.ts`: a market opens at 50%, levels at 50.5% up and 49.5% down.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const M = 1_000_000n;
const MAX = 10n ** 15n;
type Market = Awaited<ReturnType<typeof makeMarket>>;
const idOf = (m: Market, side: 'yes' | 'no') => (side === 'yes' ? m.yes : m.no);
const market = (accountId: string, m: Market, side: 'yes' | 'no', shares: bigint) =>
  trade(accountId, m.marketId, idOf(m, side), shares, MAX, null, db);
const limit = (
  accountId: string,
  m: Market,
  side: 'yes' | 'no',
  action: 'buy' | 'sell',
  shares: bigint,
  level: number,
  extra: { timeInForce?: TimeInForce; postOnly?: boolean } = {},
) =>
  placeLimitOrder(
    {
      accountId,
      marketId: m.marketId,
      outcome: side,
      side: action,
      sharesMicro: shares,
      limitLevel: level,
      idempotencyKey: null,
      via: null,
      ...extra,
    },
    db,
  );
const sound = async () => expect((await checkMoney(db)).problems).toEqual([]);
const rows = async (m: Market) => db.select().from(restingOrders).where(eq(restingOrders.marketId, m.marketId));

async function openBook(handle: string) {
  const creator = await makeTrader(handle, 5_000n * M);
  const seller = await makeTrader(`seller-${handle}`);
  const shorter = await makeTrader(`shorter-${handle}`);
  const cash = await makeTrader(`cash-${handle}`);
  const m = await makeMarket(creator.id, `tif-${handle}`, `tif-${handle}`, 'book');
  await market(seller.id, m, 'yes', 20n * M);
  await market(shorter.id, m, 'no', 20n * M);
  return { m, seller, shorter, cash };
}

describe('time in force, post only, one order, cancel all (issue #219)', () => {
  it('F-219-tif-ioc: fills what crosses, cancels the rest without resting, and holds nothing', async () => {
    const { m, seller, cash } = await openBook('ioc');
    await limit(seller.id, m, 'yes', 'sell', 4n * M, 50);
    const total = await totalBalance();
    const before = await balanceOf(cash.id);
    // Buys 10 at up to 50%: 4 from the resting sale; the maker's levels start at 50.5%, so 6 are left over.
    const placed = await limit(cash.id, m, 'yes', 'buy', 10n * M, 50, { timeInForce: 'IOC' });
    expect(placed.fill?.sharesMicro).toBe(4n * M);
    expect(placed.order).toMatchObject({
      status: 'cancelled',
      closedFor: 'user',
      escrowMicro: 0n,
      filledMicro: 4n * M,
      remainingMicro: 6n * M,
    });
    // Only the 4 shares at 50% were paid for: no escrow is left for the rest.
    expect(before - (await balanceOf(cash.id))).toBe(2n * M);
    expect(await heldEscrowMicro(db, cash.id)).toBe(0n);
    expect(await totalBalance()).toBe(total);
    expect(await getLimitOrder(cash.id, placed.order.id, db)).toMatchObject({ status: 'cancelled' });
    // An IOC order that crosses nothing is a cancelled order with nothing filled, and no fill.
    const none = await limit(cash.id, m, 'yes', 'buy', 5n * M, 40, { timeInForce: 'IOC' });
    expect(none.fill).toBeNull();
    expect(none.order).toMatchObject({ status: 'cancelled', filledMicro: 0n, escrowMicro: 0n });
    expect(await balanceOf(cash.id)).toBe(before - 2n * M);
    await sound();
  });

  it('F-219-tif-fok: fills all or nothing; a refusal writes nothing', async () => {
    const { m, seller, cash } = await openBook('fok');
    await limit(seller.id, m, 'yes', 'sell', 4n * M, 50);
    const before = await balanceOf(cash.id);
    const orders = (await rows(m)).length;
    await expect(limit(cash.id, m, 'yes', 'buy', 10n * M, 50, { timeInForce: 'FOK' })).rejects.toMatchObject({
      code: 'fok_unfilled',
    });
    expect(await balanceOf(cash.id)).toBe(before);
    expect((await rows(m)).length).toBe(orders);
    // Within what the book gives it is a normal fill.
    const placed = await limit(cash.id, m, 'yes', 'buy', 4n * M, 50, { timeInForce: 'FOK' });
    expect(placed.fill?.sharesMicro).toBe(4n * M);
    expect(placed.order).toMatchObject({ status: 'filled', remainingMicro: 0n });
    await sound();
  });

  it('F-219-tif-post-only: an order that would trade now is refused; one that rests is a normal one', async () => {
    const { m, seller, cash } = await openBook('post');
    await limit(seller.id, m, 'yes', 'sell', 4n * M, 50);
    const before = await balanceOf(cash.id);
    await expect(limit(cash.id, m, 'yes', 'buy', 2n * M, 50, { postOnly: true })).rejects.toMatchObject({
      code: 'would_cross',
    });
    expect(await balanceOf(cash.id)).toBe(before);
    const rested = await limit(cash.id, m, 'yes', 'buy', 2n * M, 45, { postOnly: true });
    expect(rested.fill).toBeNull();
    expect(rested.order).toMatchObject({ status: 'open', escrowMicro: 900_000n });
    // A post-only order rests, so it cannot also be immediate-or-cancel.
    await expect(
      limit(cash.id, m, 'yes', 'buy', 2n * M, 45, { postOnly: true, timeInForce: 'IOC' }),
    ).rejects.toMatchObject({ code: 'invalid_size' });
    await sound();
  });

  it('F-219-get-limit-order: an account reads its own order, and another account order is not found', async () => {
    const { m, seller, cash } = await openBook('get');
    const placed = await limit(cash.id, m, 'yes', 'buy', 2n * M, 45);
    expect(await getLimitOrder(cash.id, placed.order.id, db)).toMatchObject({ id: placed.order.id, status: 'open' });
    await expect(getLimitOrder(seller.id, placed.order.id, db)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getLimitOrder(cash.id, '00000000-0000-4000-8000-000000000000', db)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('F-219-cancel-all: every open order of the account is cancelled with its escrow back, per market or in all', async () => {
    const a = await openBook('all-a');
    const b = await openBook('all-b');
    const { cash } = a;
    const before = await balanceOf(cash.id);
    const total = await totalBalance();
    const one = await limit(cash.id, a.m, 'yes', 'buy', 10n * M, 40);
    const two = await limit(cash.id, a.m, 'no', 'buy', 5n * M, 30);
    const three = await limit(cash.id, b.m, 'yes', 'buy', 8n * M, 45);
    const done = await limit(cash.id, a.m, 'yes', 'buy', 1n * M, 20);
    await cancelLimitOrder(cash.id, done.order.id, db);
    expect(await heldEscrowMicro(db, cash.id)).toBe(4n * M + 1_500_000n + 3_600_000n);
    expect(before - (await balanceOf(cash.id))).toBe(await heldEscrowMicro(db, cash.id));
    await sound();

    // One market only.
    const ids = await cancelAllLimitOrders(cash.id, a.m.marketId, db);
    expect(ids.sort()).toEqual([one.order.id, two.order.id].sort());
    expect(await heldEscrowMicro(db, cash.id)).toBe(3_600_000n);
    expect(await getLimitOrder(cash.id, three.order.id, db)).toMatchObject({ status: 'open' });
    // The rest, and nothing the second time.
    expect(await cancelAllLimitOrders(cash.id, null, db)).toEqual([three.order.id]);
    expect(await cancelAllLimitOrders(cash.id, null, db)).toEqual([]);
    expect(await balanceOf(cash.id)).toBe(before);
    expect(await heldEscrowMicro(db, cash.id)).toBe(0n);
    expect(await totalBalance()).toBe(total);
    const open = await db
      .select()
      .from(restingOrders)
      .where(and(eq(restingOrders.accountId, cash.id), eq(restingOrders.status, 'open')));
    expect(open).toEqual([]);
    await sound();
  });

  it('F-219-cancel-all-sales: cancelling frees the shares of open sales, and leaves other accounts orders alone', async () => {
    const { m, seller, cash } = await openBook('sales');
    const sale = await limit(seller.id, m, 'yes', 'sell', 5n * M, 60);
    const theirs = await limit(cash.id, m, 'yes', 'buy', 2n * M, 45);
    expect(await cancelAllLimitOrders(seller.id, null, db)).toEqual([sale.order.id]);
    expect(await getLimitOrder(cash.id, theirs.order.id, db)).toMatchObject({ status: 'open' });
    // The shares are free again: the same sale can be placed in full.
    await limit(seller.id, m, 'yes', 'sell', 20n * M, 60);
    await sound();
  });

  it('F-219-stake-quote: against resting asks under the maker price, the quote and the charge are the same number', async () => {
    const { m, seller, cash } = await openBook('stake');
    await limit(seller.id, m, 'yes', 'sell', 10n * M, 45);
    const q = await quote(m.marketId, m.yes, 15n * M, db, cash.id);
    const before = await balanceOf(cash.id);
    const fill = await trade(cash.id, m.marketId, m.yes, 15n * M, q.costMicro + q.feeMicro, null, db);
    expect(fill.costMicro).toBe(q.costMicro);
    expect(before - (await balanceOf(cash.id))).toBe(q.costMicro + q.feeMicro);
    await sound();
  });
  it('F-219-api-tif: the API takes timeInForce and postOnly, reads one order, cancels all, and /me says what is held', async () => {
    const { m, seller } = await openBook('api');
    const { account, token } = await personWithToken('tif-api');
    await limit(seller.id, m, 'yes', 'sell', 4n * M, 50);
    const path = `/markets/${m.marketId}/limit-orders`;
    const body = { outcome: 'yes', side: 'buy', sharesMicro: String(10n * M), limitLevel: 50 };
    const refused = await api('POST', path, { token, body: { ...body, timeInForce: 'FOK' } });
    expect([refused.status, refused.body.error.code]).toEqual([409, 'fok_unfilled']);
    const crossing = await api('POST', path, { token, body: { ...body, postOnly: true } });
    expect([crossing.status, crossing.body.error.code]).toEqual([409, 'would_cross']);
    const ioc = await api('POST', path, { token, body: { ...body, timeInForce: 'IOC' } });
    expect(ioc.status).toBe(201);
    expect(ioc.body.order).toMatchObject({ status: 'cancelled', closedFor: 'user' });
    const rests = await api('POST', path, { token, body: { ...body, limitLevel: 40, postOnly: true } });
    expect(rests.status).toBe(201);
    const id = rests.body.order.id;

    const me = await api('GET', '/me', { token });
    expect(me.body.heldMicro).toBe(String(4n * M));
    expect(me.body.availableMicro).toBe(me.body.balanceMicro);
    const one = await api('GET', `/limit-orders/${id}`, { token });
    expect([one.status, one.body.status]).toEqual([200, 'open']);
    const other = await personWithToken('tif-api-other');
    expect((await api('GET', `/limit-orders/${id}`, { token: other.token })).status).toBe(404);

    const none = await api('DELETE', '/me/limit-orders', { token: other.token });
    expect([none.status, none.body.cancelled]).toEqual([200, []]);
    const all = await api('DELETE', `/me/limit-orders?market=${m.marketId}`, { token });
    expect([all.status, all.body.cancelled]).toEqual([200, [id]]);
    expect((await api('GET', '/me', { token })).body.heldMicro).toBe('0');
    expect(await heldEscrowMicro(db, account.id)).toBe(0n);
    await sound();
  });
});
