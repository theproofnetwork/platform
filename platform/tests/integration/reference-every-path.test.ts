import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, markets } from '@/db/schema';
import { fadeMarket, setMarketFade } from '@/server/book-fade';
import { migrateMarketToBook } from '@/server/book-migration';
import { trade } from '@/server/engine';
import { cancelAllLimitOrders, cancelLimitOrder, placeLimitOrder } from '@/server/limit-orders';
import { checkMoney } from '@/server/money-check';
import { currentReference, marketColumns } from '@/server/reference';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

/**
 * Issue #219: the reference price on the market row is what the book gives now, after every change of a book: a limit
 * order that rests, a cancel, a cancel of all, the fade run by itself and by an admin, and the move of an LMSR market to
 * the book. A stale row once showed 45% on a market whose bid and ask were 72 and 73%.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const MAX = 10n ** 15n;
const M = 1_000_000n;

type Market = Awaited<ReturnType<typeof makeMarket>>;

/** The stored columns of the market equal what `currentReference` reads from the book now. */
async function expectStoredIsCurrent(id: string) {
  const [row] = await db.select().from(markets).where(eq(markets.id, id));
  const now = await currentReference(db, id);
  expect(now).not.toBeNull();
  const want = marketColumns(now!);
  expect({
    headline: row.headline,
    bestBid: row.bestBid,
    bestAsk: row.bestAsk,
    realDepth: row.realDepth,
    makerDepth: row.makerDepth,
  }).toEqual(want);
}

const rest = (accountId: string, m: Market, outcome: 'yes' | 'no', shares: bigint, level: number) =>
  placeLimitOrder(
    {
      accountId,
      marketId: m.marketId,
      outcome,
      side: 'buy',
      sharesMicro: shares,
      limitLevel: level,
      idempotencyKey: null,
      via: null,
    },
    db,
  );

describe('F-219-refprice-every-path: every change of a book stores the reference price', () => {
  it('rest, cancel, cancel all, fade and an admin fade change leave the stored price current', async () => {
    const creator = await makeTrader('creator-every');
    const alice = await makeTrader('alice-every');
    const bob = await makeTrader('bob-every');
    const admin = await makeTrader(`admin-${creator.handle}`);
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.id));
    const m = await makeMarket(creator.id, 'every-path', 'every-path', 'book');
    await trade(alice.id, m.marketId, m.yes, 20n * M, MAX, null, db);
    await expectStoredIsCurrent(m.marketId);

    const before = (await db.select().from(markets).where(eq(markets.id, m.marketId)))[0];
    const first = await rest(alice.id, m, 'yes', 200n * M, 45);
    await rest(bob.id, m, 'no', 200n * M, 47);
    await rest(bob.id, m, 'no', 50n * M, 46);
    const after = (await db.select().from(markets).where(eq(markets.id, m.marketId)))[0];
    // The real depth moved what the row holds, so the checks below compare something that changes.
    expect(after.realDepth).not.toEqual(before.realDepth);
    await expectStoredIsCurrent(m.marketId);

    await cancelLimitOrder(alice.id, first.order.id, db);
    await expectStoredIsCurrent(m.marketId);

    await setMarketFade(m.marketId, { rule: { holdMs: 0 } }, admin, db);
    await expectStoredIsCurrent(m.marketId);
    await fadeMarket(m.marketId, {}, db);
    await expectStoredIsCurrent(m.marketId);

    await cancelAllLimitOrders(bob.id, m.marketId, db);
    await expectStoredIsCurrent(m.marketId);

    const report = await checkMoney(db);
    expect(report.problems).toEqual([]);
    expect(report.differenceMicro).toBe(0n);
  });

  it('moving a traded LMSR market to the book stores the book’s price', async () => {
    const creator = await makeTrader('creator-move');
    const alice = await makeTrader('alice-move');
    const admin = await makeTrader(`admin-${creator.handle}`);
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.id));
    const m = await makeMarket(creator.id, 'move-path', 'move-path', 'lmsr');
    await trade(alice.id, m.marketId, m.yes, 37n * M, MAX, null, db);
    const done = await migrateMarketToBook(m.marketId, admin.id, db);
    expect(done.status).toBe('migrated');
    await expectStoredIsCurrent(m.marketId);
  });
});
