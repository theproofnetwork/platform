import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, markets, settings } from '@/db/schema';
import { accountNetWorth, accountPositions } from '@/server/views';
import { previewVoid, quote, resolve, trade, voidMarket } from '@/server/engine';
import { checkMoney } from '@/server/money-check';
import { CREATOR_FEE_SHARE_BPS_KEY, DEFAULT_MARKET_MAKER_KEY, TRADE_FEE_BPS_KEY } from '@/server/settings';
import { HYPERBOLIC_TYPE, registerHyperbolicMaker } from '../helpers/hyperbolic-maker';
import { balanceOf, closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * Issue #408: the engine, the views and the money check with a market maker whose price function is not the LMSR's
 * (`tests/helpers/hyperbolic-maker.ts`), as the platform's default. The expected numbers are written here from the
 * hyperbolic cost function itself, not read from the maker: if any step still priced a market by the LMSR, or assumed
 * its pool or its pair identity, its cost, its position value or the books would differ. The same properties hold
 * for every maker under random orders in `money-model.test.ts`; these are the named cases.
 */

let remove: () => void;
beforeAll(() => {
  remove = registerHyperbolicMaker();
});
afterAll(async () => {
  remove();
  await closePool();
});
beforeEach(async () => {
  await resetDatabase();
  await db
    .insert(settings)
    .values({ key: DEFAULT_MARKET_MAKER_KEY, value: HYPERBOLIC_TYPE })
    .onConflictDoUpdate({ target: settings.key, set: { value: HYPERBOLIC_TYPE } });
}, 60_000);

const MAX = 10n ** 15n;
const M = 1_000_000n;
/** The collateral the test markets open with, and the curvature `s = 2K` that follows from it. */
const K = 100_000_000n;
const S = 2 * Number(K);

/** `C(q) = (q₀ + q₁)/2 + √((q₀ − q₁)² + s²)/2`, written again here. */
const C = (q0: number, q1: number) => (q0 + q1) / 2 + Math.hypot(q0 - q1, S) / 2;
/** What an order costs by it, rounded up once, as money is. */
const costOf = (before: [number, number], index: 0 | 1, shares: number) => {
  const after: [number, number] = [...before];
  after[index] += shares;
  return BigInt(Math.ceil(C(after[0], after[1]) - C(before[0], before[1])));
};
const yesPrice = (q0: number, q1: number) => (1 + (q0 - q1) / Math.hypot(q0 - q1, S)) / 2;

const marketRow = async (id: string) => (await db.select().from(markets).where(eq(markets.id, id)))[0];
const treasuryBalance = async () =>
  (await db.select().from(accounts).where(eq(accounts.handle, 'house:treasury')))[0]?.balanceMicro ?? 0n;

async function expectBooksAdd(granted: bigint): Promise<void> {
  expect((await checkMoney(db)).problems).toEqual([]);
  expect(await totalBalance()).toBe(granted);
}

describe('a market maker that is not the LMSR (issue #408)', () => {
  it('F-408-second-open: a market opens with the second maker, its size and its pool from the collateral', async () => {
    const creator = await makeTrader('creator');
    const m = await makeMarket(creator.id, 'second-open');
    const row = await marketRow(m.marketId);
    expect([row.maker, row.b, row.headline]).toEqual([HYPERBOLIC_TYPE, S, 0.5]);
    // The creator paid exactly the collateral, which is what the pool holds for the untraded market.
    expect(await balanceOf(row.makerAccountId)).toBe(K);
    expect(await balanceOf(creator.id)).toBe(1000n * M - K);
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-408-second-trades: orders cost, move the price and redeem pairs by its cost function, and the books keep adding up', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const bob = await makeTrader('bob');
    const m = await makeMarket(creator.id, 'second-trades');
    const granted = await totalBalance();
    let q: [number, number] = [0, 0];
    const orders: [typeof alice, 'yes' | 'no', bigint][] = [
      [alice, 'yes', 60n * M],
      [bob, 'no', 25n * M],
      [alice, 'yes', -20n * M],
      [bob, 'yes', 30n * M],
      [creator, 'yes', 10n * M],
      [bob, 'no', 1_500n],
      [alice, 'no', 400n * M],
    ];
    let orderCount = 0;
    for (const [who, side, shares] of orders) {
      const index = side === 'yes' ? 0 : 1;
      const outcome = side === 'yes' ? m.yes : m.no;
      const expected = costOf(q, index, Number(shares));
      const asked = await quote(m.marketId, outcome, shares, db, who.id);
      const fill = await trade(who.id, m.marketId, outcome, shares, MAX, null, db);
      const label = `${side} ${shares}`;
      // By the cost function, and not the LMSR's (60 YES from the start costs 34.4 here, 33.1 there).
      expect(asked.costMicro, label).toBe(expected);
      expect(fill.costMicro, label).toBe(expected);
      expect(fill.priceBefore, label).toBeCloseTo(index === 0 ? yesPrice(...q) : 1 - yesPrice(...q), 12);
      q[index] += Number(shares);
      expect(fill.priceAfter, label).toBeCloseTo(index === 0 ? yesPrice(...q) : 1 - yesPrice(...q), 12);
      // Closing a pair takes a YES and a NO from the same account and pays 1 for each, whichever maker prices.
      q = [q[0] - Number(fill.redeemedPairsMicro), q[1] - Number(fill.redeemedPairsMicro)];
      orderCount += 1;
      const row = await marketRow(m.marketId);
      expect(row.headline, label).toBeCloseTo(yesPrice(...q), 12);
      // The pool is its value for the state, rounded up per order: never below it, at most one micro-unit per order over.
      const pool = Number(await balanceOf(row.makerAccountId));
      expect(pool - C(...q), label).toBeGreaterThanOrEqual(-1e-3);
      expect(pool - C(...q), label).toBeLessThanOrEqual(orderCount + 1 + 1e-3);
      await expectBooksAdd(granted);
    }
    // Pairs were closed (bob held 25 NO and bought 30 YES), and the first order is the one the LMSR would price lower.
    expect(q[0]).toBeLessThan(60e6 - 20e6 + 30e6 + 10e6);
    expect(costOf([0, 0], 0, 60e6)).toBe(34_403_066n);
  });

  it('F-408-second-positions: what a position is worth is the second maker’s price and its sale proceeds', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const m = await makeMarket(creator.id, 'second-positions');
    const fill = await trade(alice.id, m.marketId, m.yes, 60n * M, MAX, null, db);
    await trade(creator.id, m.marketId, m.no, 15n * M, MAX, null, db);
    const q: [number, number] = [60e6, 15e6];
    const [held] = await accountPositions(alice.id, db);
    expect([held.outcome, held.sharesMicro, held.costBasisMicro]).toEqual(['yes', 60n * M, fill.costMicro]);
    expect(held.price).toBeCloseTo(yesPrice(...q), 12);
    expect(held.markMicro).toBe(BigInt(Math.floor(60e6 * yesPrice(...q))));
    // Selling all of it back pays what the cost function says, less nothing (no fee set).
    const sale = -costOf(q, 0, -60e6);
    expect(held.saleValueMicro).toBe(sale);
    expect((await quote(m.marketId, m.yes, -60n * M, db, alice.id)).costMicro).toBe(-sale);
    const worth = await accountNetWorth({ id: alice.id, balanceMicro: await balanceOf(alice.id) }, db);
    expect(worth.netWorthMicro).toBe(1000n * M - fill.costMicro + sale);
  });

  it('F-408-second-void: a void gives every account its cost and its fee back, and no fee is kept', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const bob = await makeTrader('bob');
    const admin = await makeTrader('admin', 0n);
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.id));
    for (const [key, value] of [
      [TRADE_FEE_BPS_KEY, 300],
      [CREATOR_FEE_SHARE_BPS_KEY, 5000],
    ] as const)
      await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    const m = await makeMarket(creator.id, 'second-void');
    const granted = await totalBalance();
    await trade(alice.id, m.marketId, m.yes, 40n * M, MAX, null, db);
    await trade(bob.id, m.marketId, m.no, 25n * M, MAX, null, db);
    await trade(alice.id, m.marketId, m.yes, -15n * M, MAX, null, db);
    await trade(alice.id, m.marketId, m.no, 10n * M, MAX, null, db);
    await trade(creator.id, m.marketId, m.yes, 5n * M, MAX, null, db);
    expect((await marketRow(m.marketId)).feePotMicro).toBeGreaterThan(0n);
    await expectBooksAdd(granted);

    const preview = await previewVoid(m.marketId, admin.id, db);
    expect(preview.shortfallMicro).toBe(0n);
    const voided = await voidMarket(m.marketId, admin.id, 'a reason', db);
    expect(voided.shortfallMicro).toBe(0n);
    // Everyone has what they began with: the fees went back out of the pot with the costs.
    expect([await balanceOf(alice.id), await balanceOf(bob.id), await balanceOf(creator.id)]).toEqual([
      1000n * M,
      1000n * M,
      1000n * M,
    ]);
    expect(await treasuryBalance()).toBe(0n);
    const after = await marketRow(m.marketId);
    expect([after.feePotMicro, await balanceOf(after.makerAccountId)]).toEqual([0n, 0n]);
    await expectBooksAdd(granted);
  });

  it('F-408-second-resolve: the winners are paid a unit a share, the creator gets what the pool has left, and it ends empty', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const bob = await makeTrader('bob');
    const m = await makeMarket(creator.id, 'second-resolve');
    const granted = await totalBalance();
    await trade(alice.id, m.marketId, m.yes, 60n * M, MAX, null, db);
    await trade(bob.id, m.marketId, m.no, 25n * M, MAX, null, db);
    await trade(bob.id, m.marketId, m.yes, 30n * M, MAX, null, db); // closes 25 pairs
    const before = await marketRow(m.marketId);
    const pool = await balanceOf(before.makerAccountId);
    const [aliceBefore, bobBefore, creatorBefore] = [
      await balanceOf(alice.id),
      await balanceOf(bob.id),
      await balanceOf(creator.id),
    ];
    expect(await resolve(m.marketId, 'yes', null, db)).toBe(true);
    // Alice holds 60 YES, bob 5 (30 bought, 25 closed against his NO): 65 units are paid, the rest goes to the creator.
    expect([await balanceOf(alice.id), await balanceOf(bob.id)]).toEqual([aliceBefore + 60n * M, bobBefore + 5n * M]);
    expect(await balanceOf(creator.id)).toBe(creatorBefore + pool - 65n * M);
    expect(await balanceOf(before.makerAccountId)).toBe(0n);
    // The pool always covered the claim, as `C(q) ≥ max q` for this maker too: the creator lost at most its collateral.
    expect(pool).toBeGreaterThanOrEqual(65n * M);
    expect(await balanceOf(creator.id)).toBeGreaterThanOrEqual(1000n * M - K);
    await expectBooksAdd(granted);
  });

  it('F-408-second-keeps-type: a market keeps its maker when the default changes, and each prices its own orders', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const hyper = await makeMarket(creator.id, 'keeps-hyper');
    await db.update(settings).set({ value: 'lmsr' }).where(eq(settings.key, DEFAULT_MARKET_MAKER_KEY));
    const lmsr = await makeMarket(creator.id, 'keeps-lmsr');
    expect([(await marketRow(hyper.marketId)).maker, (await marketRow(lmsr.marketId)).maker]).toEqual([
      HYPERBOLIC_TYPE,
      'lmsr',
    ]);
    const a = await trade(alice.id, hyper.marketId, hyper.yes, 60n * M, MAX, null, db);
    const b = await trade(alice.id, lmsr.marketId, lmsr.yes, 60n * M, MAX, null, db);
    expect(a.costMicro).toBe(34_403_066n);
    // The LMSR's cost for the same order at the same collateral, as the parity test holds it.
    expect(b.costMicro).toBe(33_096_939n);
    await expectBooksAdd(await totalBalance());
  });
});
