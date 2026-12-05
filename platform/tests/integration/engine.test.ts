import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { accounts, ledgerEntries, markets, outcomes } from '@/db/schema';
import {
  createMarket,
  makerValueMicro,
  marketCollateralMicro,
  quote,
  resolve,
  trade,
  TREASURY_HANDLE,
  voidMarket,
} from '@/server/engine';
import { reconcileBalances } from '@/server/ledger';
import { sendTransfer } from '@/server/transfers';
import { prices } from '@/lib/lmsr';
import { unitsToMicro } from '@/lib/money';
import {
  balanceOf,
  closePool,
  db,
  givenGiftTreasury,
  makeChallenge,
  makeMarket,
  makeTrader,
  makeVerifier,
  resetDatabase,
  STARTING_MICRO,
  totalBalance,
} from './helpers';

// Transfers are paused (issue #285); these tests are of transfers as they work when on.
vi.mock('@/lib/transfer-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transfer-limits')>()),
  TRANSFERS_ENABLED: true,
}));

const MAX = 10n ** 15n;

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

async function openMarket() {
  const creator = await makeTrader('creator');
  return { creator, market: await makeMarket(creator.id) };
}

async function makerOf(marketId: string) {
  const [m] = await db.select().from(markets).where(eq(markets.id, marketId));
  return m.makerAccountId;
}

async function boardPrices(marketId: string): Promise<number[]> {
  const [m] = await db.select().from(markets).where(eq(markets.id, marketId));
  const rows = (await db.select().from(outcomes).where(eq(outcomes.marketId, marketId))).toSorted(
    (a, b) => a.ordinal - b.ordinal,
  );
  return prices(
    rows.map((r) => Number(r.sharesMicro)),
    m.b,
  );
}

describe('createMarket', () => {
  it('moves the creator’s collateral, b · ln 2, into the maker, at 50/50', async () => {
    const { creator, market } = await openMarket();
    expect(market.collateralMicro - marketCollateralMicro()).toBeGreaterThanOrEqual(0n);
    expect(market.collateralMicro - marketCollateralMicro()).toBeLessThanOrEqual(1n);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO - market.collateralMicro);
    expect(await balanceOf(await makerOf(market.marketId))).toBe(market.collateralMicro);
    expect(await boardPrices(market.marketId)).toEqual([0.5, 0.5]);
    expect(await totalBalance()).toBe(STARTING_MICRO);
  });

  it('refuses a due date in the past, a creator who cannot pay, and a second market on the same pair', async () => {
    const creator = await makeTrader('creator');
    const challenge = await makeChallenge('c');
    const verifier = await makeVerifier();
    const input = { challengeId: challenge.id, verifierId: verifier.id, creatorId: creator.id };
    const dueAt = new Date(Date.now() + 86_400_000);

    await expect(createMarket({ ...input, dueAt: new Date(Date.now() - 1000) }, db)).rejects.toMatchObject({
      code: 'invalid_due_date',
    });
    const poor = await makeTrader('poor', unitsToMicro(1));
    await expect(createMarket({ ...input, creatorId: poor.id, dueAt }, db)).rejects.toMatchObject({
      code: 'insufficient_balance',
    });
    await createMarket({ ...input, dueAt }, db);
    await expect(createMarket({ ...input, dueAt }, db)).rejects.toMatchObject({ code: 'market_exists' });
  });

  it('uses the first gift once across concurrent opens, then charges for a paid market', async () => {
    const creator = await makeTrader('creator', STARTING_MICRO, 1);
    const collateral = marketCollateralMicro();
    const challenge = await makeChallenge('gift');
    const input = { challengeId: challenge.id, creatorId: creator.id, requireGift: true };
    const results = await Promise.allSettled([
      createMarket({ ...input, dueAt: new Date(Date.now() + 86_400_000) }, db),
      createMarket({ ...input, dueAt: new Date(Date.now() + 172_800_000) }, db),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'market_gift_unavailable' },
    });
    const [gift] = await db.select().from(markets);
    const [treasury] = await db.select().from(accounts).where(eq(accounts.handle, TREASURY_HANDLE));
    const treasuryId = treasury.id;
    expect(gift).toMatchObject({ createdBy: creator.id, collateralSponsorId: treasuryId, collateralMicro: collateral });
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO);
    expect(await balanceOf(treasuryId)).toBe(0n);
    expect(await balanceOf(gift.makerAccountId)).toBe(collateral);

    await makeMarket(creator.id, 'paid');
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO - collateral);
    expect(await balanceOf(treasuryId)).toBe(0n);
    const grants = await db
      .select()
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.accountId, treasuryId), eq(ledgerEntries.reason, 'grant')));
    expect(grants).toMatchObject([{ deltaMicro: collateral, marketId: gift.id }]);
    expect(await totalBalance()).toBe(STARTING_MICRO + collateral);
    expect(await reconcileBalances(db)).toEqual([]);
  });

  it('returns legacy gifted collateral to its sponsor on resolution and void', async () => {
    const creator = await makeTrader('creator', 0n);
    const actor = await makeTrader('operator', 0n);
    const treasuryId = await givenGiftTreasury(2n);
    const collateral = marketCollateralMicro();
    await db.update(accounts).set({ freeMarketCreations: 2 }).where(eq(accounts.id, creator.id));

    const resolved = await makeMarket(creator.id, 'resolves');
    const voided = await makeMarket(creator.id, 'voids');
    await db.update(markets).set({ sponsoredCollateralMicro: null });
    expect(await balanceOf(treasuryId)).toBe(0n);
    expect(await resolve(resolved.marketId, 'no', null, db)).toBe(true);
    expect(await balanceOf(treasuryId)).toBe(collateral);
    const refund = await voidMarket(voided.marketId, actor.id, 'test void', db);
    expect(refund.creatorMicro).toBe(0n);
    expect(refund.refunds).toMatchObject([{ accountId: treasuryId, refundMicro: collateral }]);
    expect(await balanceOf(treasuryId)).toBe(2n * collateral);
    expect(await balanceOf(creator.id)).toBe(0n);
    expect(await reconcileBalances(db)).toEqual([]);
  });
});

describe('trade', () => {
  it('quotes without writing, then fills at the quoted cost and keeps the maker at C(q)', async () => {
    const { market } = await openMarket();
    const trader = await makeTrader('t');
    const q = await quote(market.marketId, market.yes, 10_000_000n, db);
    expect(await boardPrices(market.marketId)).toEqual([0.5, 0.5]);
    const fill = await trade(trader.id, market.marketId, market.yes, 10_000_000n, q.costMicro, null, db);
    expect(fill.costMicro).toBe(q.costMicro);
    expect(fill.priceAfter).toBeGreaterThan(0.5);
    expect(await balanceOf(await makerOf(market.marketId))).toBe(await makerValueMicro(market.marketId, db));
    expect(await totalBalance()).toBe(2n * STARTING_MICRO);
  });

  it('enforces slippage, balance and no naked shorts', async () => {
    const { market } = await openMarket();
    const trader = await makeTrader('t', unitsToMicro(1));
    await expect(trade(trader.id, market.marketId, market.yes, 10_000_000n, 1n, null, db)).rejects.toMatchObject({
      code: 'slippage_exceeded',
    });
    await expect(trade(trader.id, market.marketId, market.yes, 10_000_000n, MAX, null, db)).rejects.toMatchObject({
      code: 'insufficient_balance',
    });
    await expect(trade(trader.id, market.marketId, market.no, -1_000_000n, MAX, null, db)).rejects.toMatchObject({
      code: 'insufficient_shares',
    });
  });

  it('replays an idempotent retry instead of trading twice', async () => {
    const { market } = await openMarket();
    const trader = await makeTrader('t');
    const a = await trade(trader.id, market.marketId, market.yes, 1_000_000n, MAX, 'k1', db);
    const b = await trade(trader.id, market.marketId, market.yes, 1_000_000n, MAX, 'k1', db);
    expect(b.replayed).toBe(true);
    expect(b.orderId).toBe(a.orderId);
    expect(b.positionAfterMicro).toBe(1_000_000n);
  });

  it('a round trip never profits', async () => {
    const { market } = await openMarket();
    const trader = await makeTrader('t');
    await trade(trader.id, market.marketId, market.yes, 7_654_321n, MAX, null, db);
    await trade(trader.id, market.marketId, market.yes, -7_654_321n, MAX, null, db);
    expect(await balanceOf(trader.id)).toBeLessThanOrEqual(STARTING_MICRO);
  });

  it('stops at the due date and after resolution', async () => {
    const { market } = await openMarket();
    const trader = await makeTrader('t');
    await db
      .update(markets)
      .set({ dueAt: new Date(Date.now() - 1000) })
      .where(eq(markets.id, market.marketId));
    await expect(trade(trader.id, market.marketId, market.yes, 1_000_000n, MAX, null, db)).rejects.toMatchObject({
      code: 'market_closed',
    });
    await resolve(market.marketId, 'no', null, db);
    await expect(trade(trader.id, market.marketId, market.yes, 1_000_000n, MAX, null, db)).rejects.toMatchObject({
      code: 'market_not_open',
    });
  });
});

describe('resolve', () => {
  it('pays winners 1 per share, returns the maker’s rest to the creator, and conserves credits, transfers after it included (I70)', async () => {
    const { creator, market } = await openMarket();
    const alice = await makeTrader('alice');
    const bob = await makeTrader('bob');
    await trade(alice.id, market.marketId, market.yes, 80_000_000n, MAX, null, db);
    await trade(bob.id, market.marketId, market.no, 30_000_000n, MAX, null, db);
    const aliceBefore = await balanceOf(alice.id);
    const bobBefore = await balanceOf(bob.id);
    const maker = await makerOf(market.marketId);
    const makerBefore = await balanceOf(maker);

    expect(await resolve(market.marketId, 'yes', null, db)).toBe(true);
    expect(await resolve(market.marketId, 'yes', null, db)).toBe(false); // idempotent

    expect(await balanceOf(alice.id)).toBe(aliceBefore + 80_000_000n);
    expect(await balanceOf(bob.id)).toBe(bobBefore);
    expect(await balanceOf(maker)).toBe(0n);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO - market.collateralMicro + makerBefore - 80_000_000n);
    const [m] = await db.select().from(markets).where(eq(markets.id, market.marketId));
    expect(m.status).toBe('resolved');
    expect(await totalBalance()).toBe(3n * STARTING_MICRO);
    expect(await reconcileBalances(db)).toEqual([]);
    const [house] = await db.select().from(accounts).where(eq(accounts.id, maker));
    expect(house.isHouse).toBe(true);

    // Money sent between traders afterwards moves balances, never the total (issue #70): the winner
    // sends from her profit; the loser, below his grant, can send nothing.
    const creatorAfter = await balanceOf(creator.id);
    await sendTransfer({ fromAccountId: alice.id, to: 'creator', amountMicro: 5_000_000n }, db);
    await expect(
      sendTransfer({ fromAccountId: bob.id, to: 'creator', amountMicro: 2_000_000n }, db),
    ).rejects.toMatchObject({ code: 'exceeds_sendable' });
    expect(await balanceOf(creator.id)).toBe(creatorAfter + 5_000_000n);
    expect(await totalBalance()).toBe(3n * STARTING_MICRO);
    expect(await reconcileBalances(db)).toEqual([]);
  });
});
