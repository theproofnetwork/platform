import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, markets, orders, outcomes, positions, restingOrders, settings } from '@/db/schema';
import { pauseMarket, resolve, trade, voidMarket } from '@/server/engine';
import { cancelLimitOrder, depthByLevel, MIN_REST_MICRO, placeLimitOrder } from '@/server/limit-orders';
import { checkMoney } from '@/server/money-check';
import { CREATOR_FEE_SHARE_BPS_KEY, TRADE_FEE_BPS_KEY } from '@/server/settings';
import { balanceOf, closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * Issue #219, step 8 of `specs/market-maker.md` (section 9): limit orders on a market whose maker is a book. The rules of
 * matching are `tests/unit/matching.test.ts`; this is the engine around them: the money (escrow, fills, pairs, the fee),
 * the locks on shares, the caps, and what resolve and void do with open orders. The ladder is the book here: a market
 * opens at 50%, its levels around it are at 50.5% (up) and 49.5% (down), so an order at 50% is inside its spread.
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
  key: string | null = null,
) =>
  placeLimitOrder(
    {
      accountId,
      marketId: m.marketId,
      outcome: side,
      side: action,
      sharesMicro: shares,
      limitLevel: level,
      idempotencyKey: key,
      via: null,
    },
    db,
  );

const held = async (accountId: string, m: Market, side: 'yes' | 'no'): Promise<bigint> => {
  const [row] = await db
    .select()
    .from(positions)
    .where(and(eq(positions.accountId, accountId), eq(positions.outcomeId, idOf(m, side))));
  return row?.sharesMicro ?? 0n;
};
const counts = async (m: Market): Promise<bigint[]> =>
  (await db.select().from(outcomes).where(eq(outcomes.marketId, m.marketId)).orderBy(asc(outcomes.ordinal))).map(
    (o) => o.sharesMicro,
  );
const makerOf = async (m: Market) =>
  (await db.select().from(markets).where(eq(markets.id, m.marketId)))[0].makerAccountId;
const sound = async () => expect((await checkMoney(db)).problems).toEqual([]);

/**
 * A market at 50% with `holder` (20 YES), `shorter` (20 NO) and a `cash` account, the maker back at its opening
 * position, so that an order at 50% is better than the maker's levels on both sides.
 */
async function openBook(handle = 'creator') {
  const creator = await makeTrader(handle, 5_000n * M);
  const holder = await makeTrader(`holder-${handle}`);
  const shorter = await makeTrader(`shorter-${handle}`);
  const cash = await makeTrader(`cash-${handle}`);
  const starts = {
    creator: await balanceOf(creator.id),
    holder: await balanceOf(holder.id),
    shorter: await balanceOf(shorter.id),
    cash: await balanceOf(cash.id),
  };
  const m = await makeMarket(creator.id, `book-${handle}`, `book-${handle}`, 'book');
  await market(holder.id, m, 'yes', 20n * M);
  await market(shorter.id, m, 'no', 20n * M);
  return { creator, m, holder, shorter, cash, starts };
}

describe('limit orders on a market with a book (issue #219)', () => {
  it('F-219-limit-unsupported: the LMSR has no levels and refuses a limit order, with its own code', async () => {
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'lmsr-market');
    const trader = await makeTrader('trader');
    await expect(limit(trader.id, m, 'yes', 'buy', 5n * M, 40)).rejects.toMatchObject({
      code: 'limit_orders_unsupported',
    });
    await sound();
  });

  it('F-219-limit-rest-and-cancel: a buy that does not cross rests with its cash in escrow, and a cancel gives it back', async () => {
    const { m, cash } = await openBook();
    const maker = await makerOf(m);
    const before = await balanceOf(cash.id);
    const makerBefore = await balanceOf(maker);
    const placed = await limit(cash.id, m, 'yes', 'buy', 10n * M, 40);
    expect(placed.fill).toBeNull();
    expect(placed.order).toMatchObject({
      status: 'open',
      remainingMicro: 10n * M,
      escrowMicro: 4n * M,
      limitLevel: 40,
    });
    // 10 shares at 40%: 4 credits, held in the maker's account, counted apart from its pool.
    expect(await balanceOf(cash.id)).toBe(before - 4n * M);
    expect(await balanceOf(maker)).toBe(makerBefore + 4n * M);
    await sound();

    const cancelled = await cancelLimitOrder(cash.id, placed.order.id, db);
    expect(cancelled).toMatchObject({ status: 'cancelled', closedFor: 'user', escrowMicro: 0n });
    expect(await balanceOf(cash.id)).toBe(before);
    expect(await balanceOf(maker)).toBe(makerBefore);
    await expect(cancelLimitOrder(cash.id, placed.order.id, db)).rejects.toMatchObject({ code: 'order_not_open' });
    await sound();
  });

  it('F-219-limit-reference: a resting buy inside the maker’s spread is the market’s best bid, and a cancel takes it away', async () => {
    const { m, cash } = await openBook('reference');
    const bestBid = async () => (await db.select().from(markets).where(eq(markets.id, m.marketId)))[0].bestBid;
    const before = await bestBid();
    expect(before).toBeLessThan(0.5);
    const placed = await limit(cash.id, m, 'yes', 'buy', 10n * M, 50);
    expect(await bestBid()).toBeCloseTo(0.5, 9);
    await cancelLimitOrder(cash.id, placed.order.id, db);
    expect(await bestBid()).toBe(before);
    await sound();
  });

  it('F-219-limit-owner-only: nobody cancels another account’s order, and an unknown one is not found', async () => {
    const { m, cash, holder } = await openBook();
    const placed = await limit(cash.id, m, 'yes', 'buy', 5n * M, 30);
    await expect(cancelLimitOrder(holder.id, placed.order.id, db)).rejects.toMatchObject({ code: 'not_found' });
    await expect(cancelLimitOrder(cash.id, '00000000-0000-4000-8000-000000000000', db)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('F-219-limit-transfer: a resting buy meets a seller at its own price, before the maker’s level; the maker is untouched', async () => {
    const { m, cash, holder } = await openBook();
    const maker = await makerOf(m);
    await limit(cash.id, m, 'yes', 'buy', 10n * M, 50);
    const [cashBefore, holderBefore, makerBefore, countsBefore] = [
      await balanceOf(cash.id),
      await balanceOf(holder.id),
      await balanceOf(maker),
      await counts(m),
    ];
    const fill = await market(holder.id, m, 'yes', -10n * M);
    // 10 shares at 50%: 5 credits, to the seller out of the buyer's escrow.
    expect(fill.costMicro).toBe(-5n * M);
    expect(await balanceOf(holder.id)).toBe(holderBefore + 5n * M);
    expect(await balanceOf(cash.id)).toBe(cashBefore);
    expect(await balanceOf(maker)).toBe(makerBefore - 5n * M);
    expect(await held(cash.id, m, 'yes')).toBe(10n * M);
    expect(await held(holder.id, m, 'yes')).toBe(10n * M);
    expect(await counts(m)).toEqual(countsBefore);
    const [rest] = await db.select().from(restingOrders).where(eq(restingOrders.accountId, cash.id));
    expect(rest).toMatchObject({ status: 'filled', remainingMicro: 0n, escrowMicro: 0n });
    await sound();
  });

  it('F-219-limit-mint: two buys of opposite outcomes make a pair: the pool and both counts grow by the size, for exactly 1 credit a pair', async () => {
    const { m, cash, shorter } = await openBook();
    const maker = await makerOf(m);
    await limit(cash.id, m, 'yes', 'buy', 10n * M, 50);
    const [makerBefore, countsBefore, shorterBefore] = [
      await balanceOf(maker),
      await counts(m),
      await balanceOf(shorter.id),
    ];
    const fill = await market(shorter.id, m, 'no', 10n * M);
    // NO at 50% is 5 credits, and the buyer's 5 credits in escrow make the 10 the pair pays out.
    expect(fill.costMicro).toBe(5n * M);
    expect(await balanceOf(shorter.id)).toBe(shorterBefore - 5n * M);
    expect(await balanceOf(maker)).toBe(makerBefore + 5n * M);
    expect(await counts(m)).toEqual([countsBefore[0] + 10n * M, countsBefore[1] + 10n * M]);
    expect(await held(cash.id, m, 'yes')).toBe(10n * M);
    expect(await held(shorter.id, m, 'no')).toBe(30n * M);
    await sound();
  });

  it('F-219-limit-merge: two sales of opposite outcomes hand a pair back: the pool and both counts fall by the size', async () => {
    const { m, holder, shorter } = await openBook();
    const maker = await makerOf(m);
    await limit(holder.id, m, 'yes', 'sell', 10n * M, 50);
    const [makerBefore, countsBefore, shorterBefore, holderBefore] = [
      await balanceOf(maker),
      await counts(m),
      await balanceOf(shorter.id),
      await balanceOf(holder.id),
    ];
    const fill = await market(shorter.id, m, 'no', -10n * M);
    expect(fill.costMicro).toBe(-5n * M);
    expect(await balanceOf(shorter.id)).toBe(shorterBefore + 5n * M);
    expect(await balanceOf(holder.id)).toBe(holderBefore + 5n * M);
    expect(await balanceOf(maker)).toBe(makerBefore - 10n * M);
    expect(await counts(m)).toEqual([countsBefore[0] - 10n * M, countsBefore[1] - 10n * M]);
    expect(await held(holder.id, m, 'yes')).toBe(10n * M);
    expect(await held(shorter.id, m, 'no')).toBe(10n * M);
    await sound();
  });

  it('F-219-limit-locked-shares: shares in an open sale are not for sale again, and come free on a cancel', async () => {
    const { m, holder } = await openBook();
    const first = await limit(holder.id, m, 'yes', 'sell', 15n * M, 60);
    expect(first.order.escrowMicro).toBe(0n);
    await expect(market(holder.id, m, 'yes', -10n * M)).rejects.toMatchObject({ code: 'insufficient_shares' });
    await expect(limit(holder.id, m, 'yes', 'sell', 10n * M, 70)).rejects.toMatchObject({
      code: 'insufficient_shares',
    });
    await market(holder.id, m, 'yes', -5n * M);
    await cancelLimitOrder(holder.id, first.order.id, db);
    await market(holder.id, m, 'yes', -15n * M);
    expect(await held(holder.id, m, 'yes')).toBe(0n);
    await sound();
  });

  it('F-219-limit-self-cross: an order that would meet one of its own account’s resting orders is refused, nothing is written', async () => {
    const { m, holder } = await openBook();
    await limit(holder.id, m, 'yes', 'sell', 10n * M, 50);
    const rows = (await db.select().from(orders)).length;
    await expect(market(holder.id, m, 'yes', 5n * M)).rejects.toMatchObject({ code: 'self_cross' });
    await expect(limit(holder.id, m, 'yes', 'buy', 5n * M, 55)).rejects.toMatchObject({ code: 'self_cross' });
    expect((await db.select().from(orders)).length).toBe(rows);
    await sound();
  });

  it('F-219-limit-crossing: a limit order fills what crosses at once and rests the rest; the fill is the order’s, at the better price', async () => {
    const { m, cash, holder } = await openBook();
    await limit(holder.id, m, 'yes', 'sell', 4n * M, 50);
    // Buys 10 at up to 55%: 4 from the resting sale at 50%, the rest from the maker's levels (50.5% and up).
    const placed = await limit(cash.id, m, 'yes', 'buy', 10n * M, 55);
    expect(placed.fill).not.toBeNull();
    expect(placed.fill!.sharesMicro).toBe(10n * M);
    expect(placed.order).toMatchObject({ status: 'filled', remainingMicro: 0n, filledMicro: 10n * M });
    expect(await held(cash.id, m, 'yes')).toBe(10n * M);
    // A limit below the levels meets nothing and rests whole.
    const rest = await limit(cash.id, m, 'yes', 'buy', 10n * M, 45);
    expect(rest.fill).toBeNull();
    expect(rest.order.status).toBe('open');
    await sound();
  });

  it('F-219-limit-pair-redeem: a resting buyer that is filled into a YES and a NO has the pair closed at 1 credit, in the same transaction', async () => {
    const { m, cash, shorter } = await openBook();
    const taker = await makeTrader('taker');
    // The account holds 10 YES, and the maker is back at its opening position, so 50% is inside its spread again.
    await market(cash.id, m, 'yes', 10n * M);
    await market(shorter.id, m, 'no', 10n * M);
    // Buying NO at 50 is selling YES at 50: it rests below the maker's asks.
    await limit(cash.id, m, 'no', 'buy', 10n * M, 50);
    const before = await balanceOf(cash.id);
    await market(taker.id, m, 'yes', 10n * M);
    expect(await held(cash.id, m, 'yes')).toBe(0n);
    expect(await held(cash.id, m, 'no')).toBe(0n);
    // Its 5 credits in escrow bought the NO; the pair pays 10.
    expect(await balanceOf(cash.id)).toBe(before + 10n * M);
    const mine = await db.select().from(orders).where(eq(orders.accountId, cash.id));
    expect(mine.some((o) => o.restingOrderId !== null && o.redeemedMicro === 10n * M)).toBe(true);
    await sound();
  });

  it('F-219-limit-fee: the fee is on the incoming order’s cash alone; a resting order pays none', async () => {
    for (const [key, value] of [
      [TRADE_FEE_BPS_KEY, 100],
      [CREATOR_FEE_SHARE_BPS_KEY, 0],
    ] as const) {
      await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    }
    const { m, cash, holder } = await openBook();
    const potBefore = (await db.select().from(markets).where(eq(markets.id, m.marketId)))[0].feePotMicro;
    await limit(holder.id, m, 'yes', 'sell', 10n * M, 50);
    const holderBefore = await balanceOf(holder.id);
    const fill = await market(cash.id, m, 'yes', 10n * M);
    expect(fill.costMicro).toBe(5n * M);
    expect(fill.feeMicro).toBe(50_000n);
    expect(await balanceOf(holder.id)).toBe(holderBefore + 5n * M);
    const resting = (await db.select().from(orders).where(eq(orders.accountId, holder.id))).filter(
      (o) => o.restingOrderId !== null,
    );
    expect(resting.length).toBe(1);
    expect(resting[0].feeMicro).toBe(0n);
    const [row] = await db.select().from(markets).where(eq(markets.id, m.marketId));
    expect(row.feePotMicro - potBefore).toBe(50_000n);
    await sound();
  });

  it('F-219-limit-tape: the resting side of a fill is a row of its own, which the tape and the price history leave out', async () => {
    const { m, cash, holder } = await openBook();
    await limit(holder.id, m, 'yes', 'sell', 10n * M, 50);
    const before = (await db.select().from(orders)).length;
    await market(cash.id, m, 'yes', 10n * M);
    expect((await db.select().from(orders)).length).toBe(before + 2);
    const { marketOrders } = await import('@/server/views');
    const tape = await marketOrders(m.marketId, { limit: 500, order: 'asc' }, db);
    const rows = await db.select().from(orders).where(eq(orders.marketId, m.marketId));
    expect(tape.items.length).toBe(rows.filter((o) => o.restingOrderId === null).length);
  });

  it('F-219-limit-no-caps: any number of open orders, any size from 0.01 share, and only dust is refused', async () => {
    const { m, cash, holder } = await openBook();
    for (let i = 0; i < 45; i += 1) await limit(cash.id, m, 'yes', 'buy', M, 1 + (i % 40));
    // What rests is at least 0.01 share (#219 review): dust would fill the guard of 1000 fills.
    await expect(limit(cash.id, m, 'yes', 'buy', MIN_REST_MICRO - 1n, 41)).rejects.toMatchObject({
      code: 'invalid_size',
    });
    const tiny = await limit(cash.id, m, 'yes', 'buy', MIN_REST_MICRO, 41);
    expect(tiny.order.status).toBe('open');
    await sound();
    // The smallest order is met like any other, as part of a taker that costs something.
    await limit(holder.id, m, 'yes', 'sell', 3n * M, 41);
    await sound();
    await expect(limit(cash.id, m, 'yes', 'buy', 0n, 21)).rejects.toMatchObject({ code: 'invalid_size' });
  });

  it('F-219-limit-pause: a paused market takes no new order, and still lets an owner cancel', async () => {
    const { m, cash } = await openBook();
    const admin = await makeTrader('admin', 0n);
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.id));
    const placed = await limit(cash.id, m, 'yes', 'buy', 5n * M, 40);
    await pauseMarket(m.marketId, admin.id, 'checking', db);
    await expect(limit(cash.id, m, 'yes', 'buy', 5n * M, 41)).rejects.toMatchObject({ code: 'market_paused' });
    await cancelLimitOrder(cash.id, placed.order.id, db);
    await sound();
  });

  it('F-219-limit-resolve: every open order ends when the market resolves, its escrow back first; the maker is left with nothing', async () => {
    const { m, cash, holder } = await openBook();
    const start = await totalBalance();
    const [cashBefore] = [await balanceOf(cash.id)];
    await limit(cash.id, m, 'yes', 'buy', 10n * M, 40);
    await limit(holder.id, m, 'yes', 'sell', 5n * M, 70);
    await resolve(m.marketId, 'yes', null, db);
    const rows = await db.select().from(restingOrders).where(eq(restingOrders.marketId, m.marketId));
    expect(rows.map((r) => [r.status, r.closedFor]).sort()).toEqual([
      ['cancelled', 'resolved'],
      ['cancelled', 'resolved'],
    ]);
    expect(await balanceOf(cash.id)).toBe(cashBefore);
    expect(await balanceOf(await makerOf(m))).toBe(0n);
    expect(await totalBalance()).toBe(start);
    await sound();
  });

  it('F-219-limit-void: a void ends the open orders, escrow back, and refunds as before', async () => {
    const { creator, m, cash, holder, shorter, starts } = await openBook();
    const admin = await makeTrader('admin', 0n);
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.id));
    const start = await totalBalance();
    await limit(cash.id, m, 'yes', 'buy', 10n * M, 40);
    await limit(holder.id, m, 'yes', 'sell', 5n * M, 70);
    const voided = await voidMarket(m.marketId, admin.id, 'test', db, 0n);
    expect(voided.shortfallMicro).toBe(0n);
    // Every account is back where it started, the creator with its collateral, and the orders are closed.
    expect(await balanceOf(cash.id)).toBe(starts.cash);
    expect(await balanceOf(holder.id)).toBe(starts.holder);
    expect(await balanceOf(shorter.id)).toBe(starts.shorter);
    expect(await balanceOf(creator.id)).toBe(starts.creator);
    expect(await balanceOf(await makerOf(m))).toBe(0n);
    expect(await totalBalance()).toBe(start);
    const rows = await db.select().from(restingOrders).where(eq(restingOrders.marketId, m.marketId));
    expect(rows.map((r) => r.closedFor)).toEqual(['voided', 'voided']);
    await sound();
  });

  it('F-219-limit-idempotent: a retry with the same key returns the first order and places nothing twice', async () => {
    const { m, cash } = await openBook();
    const first = await limit(cash.id, m, 'yes', 'buy', 5n * M, 40, 'key-1');
    const again = await limit(cash.id, m, 'yes', 'buy', 5n * M, 40, 'key-1');
    expect(again.replayed).toBe(true);
    expect(again.order.id).toBe(first.order.id);
    expect((await db.select().from(restingOrders).where(eq(restingOrders.accountId, cash.id))).length).toBe(1);
    await expect(limit(cash.id, m, 'yes', 'buy', 6n * M, 40, 'key-1')).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
    await sound();
  });

  it('F-219-limit-depth: the depth by level names the maker, the others and the viewer’s own, and never an owner', async () => {
    const { m, cash, holder } = await openBook();
    await limit(cash.id, m, 'yes', 'buy', 7n * M, 50);
    await limit(holder.id, m, 'yes', 'buy', 3n * M, 50);
    const mine = await depthByLevel(db, m.marketId, cash.id);
    expect(mine.hasBook).toBe(true);
    const bid = mine.bids.find((l) => l.level === 50)!;
    expect(bid).toMatchObject({ ownMicro: 7n * M, othersMicro: 3n * M });
    expect(mine.asks[0].makerMicro).toBeGreaterThan(0n);
    const anonymous = await depthByLevel(db, m.marketId, null);
    expect(anonymous.bids.find((l) => l.level === 50)).toMatchObject({ ownMicro: 0n, othersMicro: 10n * M });
    // Cheapest ask first, dearest bid first.
    expect(mine.asks.map((l) => l.level)).toEqual([...mine.asks.map((l) => l.level)].sort((a, b) => a - b));
    expect(mine.bids.map((l) => l.level)).toEqual([...mine.bids.map((l) => l.level)].sort((a, b) => b - a));
  });
});
