import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts, markets, outcomes } from '@/db/schema';
import {
  addLiquidity,
  createMarket,
  makerValueMicro,
  openMarkets,
  quote,
  resolve,
  trade,
  voidMarkets,
} from '@/server/engine';
import { reconcileBalances } from '@/server/ledger';
import { prices } from '@/lib/lmsr';
import { unitsToMicro } from '@/lib/money';
import {
  balanceOf,
  closePool,
  db,
  makeProblem,
  makeTrader,
  resetDatabase,
  STARTING_MICRO,
  totalBalance,
} from './helpers';

const MAX = 10n ** 15n;

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

async function openMarket(subsidy = unitsToMicro(100)) {
  const creator = await makeTrader('creator');
  const problem = await makeProblem('p1');
  const market = await createMarket({ problemId: problem.id, creatorId: creator.id, subsidyMicro: subsidy }, db);
  return { creator, problem, market, yes: market.outcomeIds[0], no: market.outcomeIds[1] };
}

async function boardPrices(marketId: string): Promise<number[]> {
  const [m] = await db.select().from(markets).where(eq(markets.id, marketId));
  const rows = await db.select().from(outcomes).where(eq(outcomes.marketId, marketId));
  rows.sort((a, b) => a.ordinal - b.ordinal);
  return prices(
    rows.map((r) => Number(r.sharesMicro)),
    m.b,
  );
}

describe('createMarket', () => {
  it('charges the creator the subsidy into the maker, at 50/50', async () => {
    const { creator, market } = await openMarket(unitsToMicro(100));
    expect(market.status).toBe('open');
    expect(market.subsidyMicro >= unitsToMicro(100)).toBe(true);
    expect(market.subsidyMicro - unitsToMicro(100) <= 1n).toBe(true);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO - market.subsidyMicro);
    expect(await boardPrices(market.marketId)).toEqual([0.5, 0.5]);
    expect(await totalBalance()).toBe(STARTING_MICRO);
  });

  it('refuses a subsidy below the minimum', async () => {
    const creator = await makeTrader('creator');
    const problem = await makeProblem('p1');
    await expect(
      createMarket({ problemId: problem.id, creatorId: creator.id, subsidyMicro: 1n }, db),
    ).rejects.toMatchObject({ code: 'invalid_subsidy' });
  });

  it('stays pending until the problem validates, then opens or voids with refunds', async () => {
    const creator = await makeTrader('creator');
    const problem = await makeProblem('p1', 'validating');
    const m = await createMarket({ problemId: problem.id, creatorId: creator.id, subsidyMicro: unitsToMicro(50) }, db);
    expect(m.status).toBe('pending');
    const trader = await makeTrader('t');
    await expect(trade(trader.id, m.marketId, m.outcomeIds[0], 1_000_000n, MAX, null, db)).rejects.toMatchObject({
      code: 'market_not_open',
    });

    await voidMarkets(problem.id, db);
    expect(await balanceOf(creator.id)).toBe(STARTING_MICRO);
    const [row] = await db.select().from(markets).where(eq(markets.id, m.marketId));
    expect(row.status).toBe('void');

    const problem2 = await makeProblem('p2', 'validating');
    const m2 = await createMarket(
      { problemId: problem2.id, creatorId: creator.id, subsidyMicro: unitsToMicro(50) },
      db,
    );
    expect(await openMarkets(problem2.id, db)).toEqual([m2.marketId]);
  });
});

describe('trade', () => {
  it('quotes without writing, then fills at the quoted cost and keeps the maker at C(q)', async () => {
    const { market, yes } = await openMarket();
    const trader = await makeTrader('t');
    const q = await quote(market.marketId, yes, 10_000_000n, db);
    const fill = await trade(trader.id, market.marketId, yes, 10_000_000n, q.costMicro, null, db);
    expect(fill.costMicro).toBe(q.costMicro);
    expect(fill.priceAfter).toBeGreaterThan(0.5);
    const [m] = await db.select().from(markets).where(eq(markets.id, market.marketId));
    expect(await balanceOf(m.makerAccountId)).toBe(await makerValueMicro(market.marketId, db));
    expect(await totalBalance()).toBe(2n * STARTING_MICRO);
  });

  it('enforces slippage, balance and no naked shorts', async () => {
    const { market, yes, no } = await openMarket();
    const trader = await makeTrader('t', unitsToMicro(1));
    await expect(trade(trader.id, market.marketId, yes, 10_000_000n, 1n, null, db)).rejects.toMatchObject({
      code: 'slippage_exceeded',
    });
    await expect(trade(trader.id, market.marketId, yes, 10_000_000n, MAX, null, db)).rejects.toMatchObject({
      code: 'insufficient_balance',
    });
    await expect(trade(trader.id, market.marketId, no, -1n, MAX, null, db)).rejects.toMatchObject({
      code: 'insufficient_shares',
    });
  });

  it('replays an idempotent retry instead of trading twice', async () => {
    const { market, yes } = await openMarket();
    const trader = await makeTrader('t');
    const a = await trade(trader.id, market.marketId, yes, 1_000_000n, MAX, 'k1', db);
    const b = await trade(trader.id, market.marketId, yes, 1_000_000n, MAX, 'k1', db);
    expect(b.replayed).toBe(true);
    expect(b.orderId).toBe(a.orderId);
    expect(b.positionAfterMicro).toBe(1_000_000n);
  });

  it('a round trip never profits', async () => {
    const { market, yes } = await openMarket();
    const trader = await makeTrader('t');
    await trade(trader.id, market.marketId, yes, 7_654_321n, MAX, null, db);
    await trade(trader.id, market.marketId, yes, -7_654_321n, MAX, null, db);
    expect(await balanceOf(trader.id)).toBeLessThanOrEqual(STARTING_MICRO);
  });
});

describe('addLiquidity', () => {
  it('grows b without moving the price, and the maker stays at C(q)', async () => {
    const { market, yes } = await openMarket();
    const trader = await makeTrader('t');
    await trade(trader.id, market.marketId, yes, 50_000_000n, MAX, null, db);
    const before = await boardPrices(market.marketId);

    const funder = await makeTrader('funder');
    const funded = await addLiquidity(funder.id, market.marketId, unitsToMicro(200), db);
    expect(funded.b).toBeGreaterThan(market.b);
    const after = await boardPrices(market.marketId);
    expect(after[0]).toBeCloseTo(before[0], 6);

    const [m] = await db.select().from(markets).where(eq(markets.id, market.marketId));
    const maker = await balanceOf(m.makerAccountId);
    const value = await makerValueMicro(market.marketId, db);
    expect(maker - value).toBeGreaterThanOrEqual(0n);
    expect(maker - value).toBeLessThanOrEqual(2n);
  });
});

describe('resolve', () => {
  it('pays winners 1 per share, returns the residual to funders pro rata, and conserves credits', async () => {
    const { creator, market, yes, no } = await openMarket(unitsToMicro(100));
    const funder = await makeTrader('funder');
    await addLiquidity(funder.id, market.marketId, unitsToMicro(100), db);
    const alice = await makeTrader('alice');
    const bob = await makeTrader('bob');
    await trade(alice.id, market.marketId, yes, 80_000_000n, MAX, null, db);
    await trade(bob.id, market.marketId, no, 30_000_000n, MAX, null, db);
    const aliceBefore = await balanceOf(alice.id);

    await resolve(market.marketId, 'yes', null, db);
    await resolve(market.marketId, 'yes', null, db); // idempotent

    expect(await balanceOf(alice.id)).toBe(aliceBefore + 80_000_000n);
    const [m] = await db.select().from(markets).where(eq(markets.id, market.marketId));
    expect(m.status).toBe('resolved');
    expect(await balanceOf(m.makerAccountId)).toBe(0n);
    // Both funders put in about the same b, so they get about the same residual back.
    const creatorBack = (await balanceOf(creator.id)) - (STARTING_MICRO - market.subsidyMicro);
    const funderBack = (await balanceOf(funder.id)) - (STARTING_MICRO - unitsToMicro(100));
    expect(creatorBack).toBeGreaterThan(0n);
    expect(Number(creatorBack - funderBack)).toBeLessThan(Number(unitsToMicro(1)));
    expect(await totalBalance()).toBe(4n * STARTING_MICRO);
    expect(await reconcileBalances(db)).toEqual([]);
    const [house] = await db.select().from(accounts).where(eq(accounts.id, m.makerAccountId));
    expect(house.isHouse).toBe(true);
  });
});
