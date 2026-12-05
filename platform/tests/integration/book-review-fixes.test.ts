import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, markets, orders, positions, restingOrders } from '@/db/schema';
import { buildBook } from '@/lib/book';
import { MIN_ANCHOR_PIECE_MICRO, planBookMigration } from '@/lib/book-migration';
import { decodeBook, encodeBook } from '@/lib/book-params';
import { cashAt } from '@/lib/matching';
import { banAccount } from '@/server/bans';
import { quote, trade } from '@/server/engine';
import { credit } from '@/server/ledger';
import { cancelLimitOrder, MIN_REST_MICRO, placeLimitOrder } from '@/server/limit-orders';
import { book as bookMaker } from '@/server/makers/book';
import { checkMoney } from '@/server/money-check';
import { accountNetWorth, accountPositions, openPositionValues } from '@/server/views';
import { closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * Issue #219, the money review of the book market: each fix with the case that showed it. Money is checked after each
 * (`checkMoney`, the total of all balances).
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const MAX = 10n ** 15n;
const M = 1_000_000n;
type Market = Awaited<ReturnType<typeof makeMarket>>;

async function expectMoneyHolds() {
  const report = await checkMoney(db);
  expect(report.problems).toEqual([]);
  expect(report.differenceMicro).toBe(0n);
}

const limit = (
  accountId: string,
  m: Market,
  outcome: 'yes' | 'no',
  side: 'buy' | 'sell',
  sharesMicro: bigint,
  level: number,
) =>
  placeLimitOrder(
    {
      accountId,
      marketId: m.marketId,
      outcome,
      side,
      sharesMicro,
      limitLevel: level,
      idempotencyKey: null,
      via: null,
    },
    db,
  );

/** `n` bids for YES of one micro-share at `level`, written as they could rest before the minimum, funds on hold included. */
async function dustBids(m: Market, who: { id: string }, n: number, level: number) {
  const escrow = cashAt(level, 1n);
  await db.transaction(async (tx) => {
    await tx.insert(restingOrders).values(
      Array.from({ length: n }, () => ({
        marketId: m.marketId,
        accountId: who.id,
        outcome: 'yes' as const,
        side: 'buy' as const,
        limitTicks: level,
        sizeMicro: 1n,
        remainingMicro: 1n,
        escrowMicro: escrow,
        status: 'open' as const,
      })),
    );
    const [maker] = await tx.select({ id: markets.makerAccountId }).from(markets).where(eq(markets.id, m.marketId));
    await credit(tx, who.id, -escrow * BigInt(n), 'escrow', { marketId: m.marketId });
    await credit(tx, maker.id, escrow * BigInt(n), 'escrow', { marketId: m.marketId });
  });
}

async function bookMarket(slug: string) {
  const creator = await makeTrader(`creator-${slug}`);
  return makeMarket(creator.id, slug, slug, 'book');
}

describe('F-219-review: fixes from the money review of the book market', () => {
  it('F-219-review-sale-value: a position the market maker cannot take whole is valued in part, and no view throws', async () => {
    const m = await bookMarket('end-value');
    const a = await makeTrader('a-end', 5_000n * M);
    const b = await makeTrader('b-end', 5_000n * M);
    await trade(a.id, m.marketId, m.yes, 20n * M, MAX, null, db);
    const room = (await quote(m.marketId, m.no, M, db)).maxSharesMicro!;
    await trade(b.id, m.marketId, m.no, room - 5n * M, MAX, null, db);
    const [row] = await db.select().from(accounts).where(eq(accounts.id, a.id));
    const worth = await accountNetWorth(row, db);
    const held = await accountPositions(a.id, db);
    const ranked = await openPositionValues([a.id], db);
    const sale = held.reduce((s, p) => s + (p.saleValueMicro ?? 0n), 0n);
    // Only the 5 shares the maker can still take are worth something, at well under a credit each.
    expect(sale).toBeGreaterThan(0n);
    expect(sale).toBeLessThan(5n * M);
    expect(worth.netWorthMicro).toBe(row.balanceMicro + sale);
    expect(ranked.get(a.id)).toBe(sale);
  });

  it('F-219-review-barred: a ban cancels the account’s open orders, and no order meets an order of a barred account', async () => {
    const m = await bookMarket('barred');
    const admin = await makeTrader('admin-barred');
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.id));
    const alice = await makeTrader('alice-barred');
    const bob = await makeTrader('bob-barred');
    const total = await totalBalance();
    const placed = await limit(alice.id, m, 'yes', 'buy', 10n * M, 40);
    await limit(bob.id, m, 'yes', 'buy', 10n * M, 39);
    // The second guard: bob's flag set by hand, his order still open, and a sale meets the maker, not him.
    await db.update(accounts).set({ bannedAt: new Date(), banReason: 'test' }).where(eq(accounts.id, bob.id));
    const [adminRow] = await db.select().from(accounts).where(eq(accounts.id, admin.id));
    await banAccount({ handle: alice.handle, reason: 'test', by: adminRow }, db);
    const [aliceOrder] = await db.select().from(restingOrders).where(eq(restingOrders.id, placed.order.id));
    expect(aliceOrder.status).toBe('cancelled');
    expect(aliceOrder.escrowMicro).toBe(0n);
    const carol = await makeTrader('carol-barred');
    // Buying NO meets the bids for YES down to 39%: bob's is passed over.
    await trade(carol.id, m.marketId, m.no, 100n * M, MAX, null, db);
    const met = await db.select().from(orders).where(eq(orders.accountId, bob.id));
    expect(met).toEqual([]);
    expect(await totalBalance()).toBe(total + 1_000n * M);
    await expectMoneyHolds();
  });

  it('F-219-review-min-rest: an order rests with at least 0.01 share, and dust past the fill guard is passed over', async () => {
    const m = await bookMarket('min-rest');
    const alice = await makeTrader('alice-min', 5_000n * M);
    await expect(limit(alice.id, m, 'yes', 'buy', MIN_REST_MICRO - 1n, 40)).rejects.toMatchObject({
      code: 'invalid_size',
      message: expect.stringContaining('0.01'),
    });
    await limit(alice.id, m, 'yes', 'buy', MIN_REST_MICRO, 40);
    // 1001 orders of one micro-share at 45%, as could rest before the minimum, with their funds on hold.
    await dustBids(m, await makeTrader('dust-min', 5_000n * M), 1001, 45);
    const bob = await makeTrader('bob-min', 5_000n * M);
    // A buy of NO through 45% for YES would meet 1001 orders: the dust is passed over and the order goes through.
    await trade(bob.id, m.marketId, m.no, 100n * M, MAX, null, db);
    await expectMoneyHolds();
  });

  it('F-219-review-escrow-worth: placing a limit buy leaves net worth as it was', async () => {
    const m = await bookMarket('escrow-worth');
    const alice = await makeTrader('alice-worth');
    const read = async () => (await db.select().from(accounts).where(eq(accounts.id, alice.id)))[0];
    const before = await accountNetWorth(await read(), db);
    await limit(alice.id, m, 'yes', 'buy', 10n * M, 40);
    const after = await read();
    expect(after.balanceMicro).toBeLessThan(STARTING);
    expect((await accountNetWorth(after, db)).netWorthMicro).toBe(before.netWorthMicro);
    expect((await openPositionValues([alice.id], db)).get(alice.id)).toBe(STARTING - after.balanceMicro);
  });

  it('F-219-review-anchor: a piece under 0.01 share next to 50% or the end is priced at that boundary, never at 0% to 100%', () => {
    const b = buildBook(144_269_504).b;
    const pool = 10n ** 12n;
    for (const x of [2n, 3n, 101n, MIN_ANCHOR_PIECE_MICRO - 1n]) {
      const plan = planBookMigration(b, [x, 0n], pool);
      // The maker buys the piece back at 50%, rounded down.
      expect(plan.anchor).toEqual({ d: x, cash: x / 2n });
      const [first] = decodeBook(plan.params, b).up;
      expect(first).toEqual({ size: x, cost: x / 2n });
    }
    const full = buildBook(b);
    const end = full.up.reduce((s, l) => s + l.size, 0n);
    const last = full.up.at(-1)!;
    for (const piece of [1n, 7n, MIN_ANCHOR_PIECE_MICRO - 1n]) {
      const levels = decodeBook(planBookMigration(b, [end - piece, 0n], 10n ** 15n).params, b).up;
      const tail = levels.at(-1)!;
      expect(tail.size).toBe(piece);
      // At the last level's price, rounded up: never past it by a micro-unit, never above 1.
      expect(tail.cost * last.size).toBeGreaterThanOrEqual(piece * last.cost);
      expect(tail.cost).toBeLessThanOrEqual(piece);
    }
  });

  it('F-219-review-zero-cost-cross: a limit order whose crossing part costs 0 rests whole', async () => {
    const m = await bookMarket('zero-cross');
    const pusher = await makeTrader('pusher-zero');
    // YES to about 45%, so the maker's NO asks start above 55%.
    await trade(pusher.id, m.marketId, m.no, 30n * M, MAX, null, db);
    // One micro-share bid for YES at 45%, as could rest before the minimum: buying NO against it costs 0.
    await dustBids(m, await makeTrader('dust-zero'), 1, 45);
    const buyer = await makeTrader('buyer-zero');
    const placed = await limit(buyer.id, m, 'no', 'buy', M, 55);
    expect(placed.fill).toBeNull();
    expect(placed.order.status).toBe('open');
    expect(placed.order.remainingMicro).toBe(M);
    await expectMoneyHolds();
  });

  it('F-219-review-cap: a book stored with a cap of levels offers no level past what one order may take', () => {
    const opened = bookMaker.open(100_000_000n);
    const params = encodeBook(buildBook(opened.b, { maxLevels: 25 }));
    for (const q of [
      [0n, 0n],
      [7n * M, 0n],
      [0n, 3n * M],
    ] as [bigint, bigint][]) {
      const state = bookMaker.stateOf(opened.b, q, params);
      for (const [direction, index, action] of [
        ['up', 0, 'buy'],
        ['down', 0, 'sell'],
      ] as const) {
        const offered = bookMaker.levels!(state, direction).reduce((s, l) => s + l.sizeMicro, 0n);
        const room = bookMaker.limit!(state, index, action).sharesMicro;
        expect(offered).toBe(room < 0n ? -room : room);
      }
    }
  });

  it('F-219-review-cancel-pairs: cancelling a sale closes the pairs it leaves free, at 1 each', async () => {
    const m = await bookMarket('cancel-pairs');
    const alice = await makeTrader('alice-pairs');
    await trade(alice.id, m.marketId, m.yes, 10n * M, MAX, null, db);
    const sale = await limit(alice.id, m, 'yes', 'sell', 10n * M, 90);
    await trade(alice.id, m.marketId, m.no, 4n * M, MAX, null, db);
    const total = await totalBalance();
    const [before] = await db.select().from(accounts).where(eq(accounts.id, alice.id));
    await cancelLimitOrder(alice.id, sale.order.id, db);
    const held = await db
      .select()
      .from(positions)
      .where(and(eq(positions.accountId, alice.id)));
    const of = (id: string) => held.find((p) => p.outcomeId === id)?.sharesMicro ?? 0n;
    expect(of(m.yes)).toBe(6n * M);
    expect(of(m.no)).toBe(0n);
    const [after] = await db.select().from(accounts).where(eq(accounts.id, alice.id));
    expect(after.balanceMicro - before.balanceMicro).toBe(4n * M);
    expect(await totalBalance()).toBe(total);
    await expectMoneyHolds();
  });
});

const STARTING = 1_000_000_000n;
