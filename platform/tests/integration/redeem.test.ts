import { and, asc, eq, inArray } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accounts, ledgerEntries, markets, orders, outcomes, positions } from '@/db/schema';
import { prices } from '@/lib/lmsr';
import { microToFloat } from '@/lib/money';
import { quote, resolve, trade, voidMarket } from '@/server/engine';
import { EngineError } from '@/server/errors';
import { credit } from '@/server/ledger';
import { checkMoney } from '@/server/money-check';
import { accountPositions, accountSettlements, profilePositions } from '@/server/views';
import {
  balanceOf,
  closePool,
  db,
  makeMarket,
  makeTrader,
  resetDatabase,
  STARTING_MICRO,
  totalBalance,
} from './helpers';

/**
 * Issue #218: an order that leaves an account holding both a YES and a NO share of a market closes the pairs in the
 * same transaction, at exactly 1 credit a pair (`MONEY.md`). The money stays where it was: the maker pays the pair,
 * its shares fall by (1, 1), and its balance, `C(q)`, falls by the same, so the price does not move.
 *
 * Each test makes its own traders and markets, with names from a counter, and checks only its own accounts.
 */

const MAX = 10n ** 15n;
const RUNS = Number(process.env.MONEY_RUNS ?? 15);
const M = 1_000_000n;

let counter = 0;
const nextName = (prefix: string) => `${prefix}-${(counter += 1)}`;

beforeAll(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

type Side = 'yes' | 'no';
type Market = Awaited<ReturnType<typeof makeMarket>>;
const outcomeOf = (m: Market, side: Side) => (side === 'yes' ? m.yes : m.no);

const buy = (accountId: string, m: Market, side: Side, shares: bigint, key: string | null = null) =>
  trade(accountId, m.marketId, outcomeOf(m, side), shares, MAX, key, db);
const sell = (accountId: string, m: Market, side: Side, shares: bigint) =>
  trade(accountId, m.marketId, outcomeOf(m, side), -shares, MAX, null, db);

async function newTrader(prefix: string, grant = STARTING_MICRO) {
  return makeTrader(nextName(prefix), grant);
}

async function held(accountId: string, m: Market): Promise<Record<Side, bigint>> {
  const rows = await db.select().from(positions).where(eq(positions.accountId, accountId));
  const of = (id: string) => rows.find((p) => p.outcomeId === id)?.sharesMicro ?? 0n;
  return { yes: of(m.yes), no: of(m.no) };
}

async function sharesOf(m: Market): Promise<bigint[]> {
  const rows = await db.select().from(outcomes).where(eq(outcomes.marketId, m.marketId)).orderBy(asc(outcomes.ordinal));
  return rows.map((r) => r.sharesMicro);
}

async function makerOf(m: Market): Promise<string> {
  const [row] = await db.select().from(markets).where(eq(markets.id, m.marketId));
  return row.makerAccountId;
}

/** The YES price as the market shows it now: from the shares it holds. */
async function priceNow(m: Market, b: number): Promise<number> {
  return prices((await sharesOf(m)).map(microToFloat), b)[0];
}

async function ledgerOf(orderId: string) {
  return db.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, orderId));
}

/** Money moved from one account to another without a trade, so that the books stay equal. */
async function drain(from: string, to: string, amount: bigint) {
  await db.transaction(async (tx) => {
    await credit(tx, from, -amount, 'adjustment');
    await credit(tx, to, amount, 'adjustment');
  });
}

async function admin() {
  const a = await newTrader('admin', 0n);
  await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, a.id));
  return a;
}

describe('an order that leaves a pair redeems it (issue #218)', () => {
  it('F-218-fill: buying the other side closes as many pairs as it buys, at 1 each, and the fill says so', async () => {
    const creator = await newTrader('creator');
    const alice = await newTrader('alice');
    const m = await makeMarket(creator.id, nextName('fill'));
    const start = await balanceOf(alice.id);

    const first = await buy(alice.id, m, 'yes', 10n * M);
    expect([first.redeemedPairsMicro, first.redeemPayoutMicro]).toEqual([0n, 0n]);
    expect(first.positionAfterMicro).toBe(10n * M);

    // 4 NO against 10 YES: 4 pairs, paid 4. What is left is 6 YES and no NO, and the fill already says so.
    const second = await buy(alice.id, m, 'no', 4n * M);
    expect([second.redeemedPairsMicro, second.redeemPayoutMicro]).toEqual([4n * M, 4n * M]);
    expect(second.positionAfterMicro).toBe(0n);
    expect(await held(alice.id, m)).toEqual({ yes: 6n * M, no: 0n });
    expect(await sharesOf(m)).toEqual([6n * M, 0n]);
    expect(second.balanceAfterMicro).toBe(start - first.costMicro - second.costMicro + 4n * M);
    expect(await balanceOf(alice.id)).toBe(second.balanceAfterMicro);

    // The ledger: the trade's pair, and the redeem's: the account paid 4 by the pool, in the order's own rows.
    const rows = await ledgerOf(second.orderId);
    const redeem = rows.filter((r) => r.reason === 'redeem');
    expect(redeem.map((r) => r.deltaMicro).sort()).toEqual([-4n * M, 4n * M]);
    expect(redeem.find((r) => r.deltaMicro > 0n)?.accountId).toBe(alice.id);
    expect(redeem.find((r) => r.deltaMicro < 0n)?.accountId).toBe(await makerOf(m));
    expect(redeem.every((r) => r.marketId === m.marketId)).toBe(true);
    expect(rows.filter((r) => r.reason === 'trade')).toHaveLength(2);
    const [row] = await db.select().from(orders).where(eq(orders.id, second.orderId));
    expect(row.redeemedMicro).toBe(4n * M);

    // More than is held: 6 pairs are closed and 14 NO are kept. The side bought first is the one that is left.
    const third = await buy(alice.id, m, 'no', 20n * M);
    expect([third.redeemedPairsMicro, third.positionAfterMicro]).toEqual([6n * M, 14n * M]);
    expect(await held(alice.id, m)).toEqual({ yes: 0n, no: 14n * M });
    expect(await sharesOf(m)).toEqual([0n, 14n * M]);

    // The market's volume is what was traded: a redeem is not a trade.
    const [market] = await db.select().from(markets).where(eq(markets.id, m.marketId));
    const volume = [first, second, third].reduce((sum, f) => sum + (f.costMicro < 0n ? -f.costMicro : f.costMicro), 0n);
    expect([market.volumeMicro, market.orderCount]).toEqual([volume, 3]);
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-218-quote: a quote for a signed-in account says what it would close; asked without one, nothing', async () => {
    const creator = await newTrader('creator');
    const alice = await newTrader('alice');
    const m = await makeMarket(creator.id, nextName('quote'));
    await buy(alice.id, m, 'yes', 10n * M);

    const withAccount = await quote(m.marketId, m.no, 4n * M, db, alice.id);
    expect([withAccount.redeemedPairsMicro, withAccount.redeemPayoutMicro]).toEqual([4n * M, 4n * M]);
    expect((await quote(m.marketId, m.no, 25n * M, db, alice.id)).redeemedPairsMicro).toBe(10n * M);
    // The side already held, or a quote nobody signed: no pair.
    expect((await quote(m.marketId, m.yes, 4n * M, db, alice.id)).redeemedPairsMicro).toBe(0n);
    expect((await quote(m.marketId, m.no, 4n * M, db)).redeemedPairsMicro).toBe(0n);
    // And the order does what the quote said.
    expect((await buy(alice.id, m, 'no', 4n * M)).redeemedPairsMicro).toBe(4n * M);
  });

  it('F-218-replay: a retried order returns the first one’s redeem, and closes nothing twice', async () => {
    const creator = await newTrader('creator');
    const alice = await newTrader('alice');
    const m = await makeMarket(creator.id, nextName('replay'));
    await buy(alice.id, m, 'yes', 10n * M);
    const first = await buy(alice.id, m, 'no', 4n * M, 'retry-1');
    const balance = await balanceOf(alice.id);
    const again = await buy(alice.id, m, 'no', 4n * M, 'retry-1');
    expect(again.replayed).toBe(true);
    expect([again.redeemedPairsMicro, again.redeemPayoutMicro]).toEqual([4n * M, 4n * M]);
    expect(again.orderId).toBe(first.orderId);
    expect(await balanceOf(alice.id)).toBe(balance);
    expect(await held(alice.id, m)).toEqual({ yes: 6n * M, no: 0n });
  });

  it('F-218-cash: buying the opposite side leaves the account with the cash that selling the same shares would (property)', async () => {
    const wasCollateral = process.env.MARKET_COLLATERAL_MICRO;
    try {
      await fc.assert(
        fc.asyncProperty(
          // The collateral sets b; a market in a state it could have reached; what is held and how much of it is closed.
          fc.integer({ min: 20, max: 400 }),
          fc.array(
            fc.record({
              side: fc.constantFrom<Side>('yes', 'no'),
              shares: fc.integer({ min: 10_000, max: 60_000_000 }),
            }),
            {
              maxLength: 3,
            },
          ),
          fc.integer({ min: 1_000_000, max: 80_000_000 }),
          fc.integer({ min: 1, max: 100 }),
          async (collateralUnits, before, heldShares, percent) => {
            process.env.MARKET_COLLATERAL_MICRO = String(collateralUnits * 1_000_000);
            const creator = await newTrader('creator');
            const prep = await newTrader('prep');
            // Two markets in the same state, and the same account in both with the same YES.
            const [a, b] = [
              await makeMarket(creator.id, nextName('sell')),
              await makeMarket(creator.id, nextName('buy')),
            ];
            for (const m of [a, b]) for (const t of before) await buy(prep.id, m, t.side, BigInt(t.shares));
            const [seller, buyer] = [await newTrader('seller'), await newTrader('buyer')];
            await buy(seller.id, a, 'yes', BigInt(heldShares));
            await buy(buyer.id, b, 'yes', BigInt(heldShares));
            expect(await sharesOf(a)).toEqual(await sharesOf(b));
            const size = (BigInt(heldShares) * BigInt(percent)) / 100n || 1n;
            const [sellerBefore, buyerBefore] = [await balanceOf(seller.id), await balanceOf(buyer.id)];

            const sold = await sell(seller.id, a, 'yes', size).catch((err: { code?: string }) => {
              // Too small to pay anything: refused, in either market.
              if (err.code === 'invalid_size') return null;
              throw err;
            });
            const closed = await buy(buyer.id, b, 'no', size).catch((err: { code?: string }) => {
              if (err.code === 'invalid_size') return null;
              throw err;
            });
            if (!sold || !closed) return;

            // The same cash, the buyer getting no more than the seller: the micro-unit, if any, is the market's.
            const cashSold = (await balanceOf(seller.id)) - sellerBefore;
            const cashClosed = (await balanceOf(buyer.id)) - buyerBefore;
            expect(cashSold - cashClosed).toBeGreaterThanOrEqual(0n);
            expect(cashSold - cashClosed).toBeLessThanOrEqual(1n);
            expect(closed.redeemedPairsMicro).toBe(size);
            // The same position, and the same market: the same shares, the same pool (a micro-unit apart at most), the price.
            expect(await held(buyer.id, b)).toEqual(await held(seller.id, a));
            expect(await sharesOf(b)).toEqual(await sharesOf(a));
            const makers = await Promise.all([a, b].map(async (m) => balanceOf(await makerOf(m))));
            expect(makers[1] - makers[0]).toBeGreaterThanOrEqual(0n);
            expect(makers[1] - makers[0]).toBeLessThanOrEqual(1n);
            const bFloat = Number(collateralUnits * 1_000_000) / Math.LN2;
            expect(await priceNow(b, bFloat)).toBe(await priceNow(a, bFloat));
          },
        ),
        { numRuns: RUNS },
      );
    } finally {
      if (wasCollateral === undefined) delete process.env.MARKET_COLLATERAL_MICRO;
      else process.env.MARKET_COLLATERAL_MICRO = wasCollateral;
    }
  }, 240_000);

  it('F-218-conserved: after each order the balances still add up, the pool fell by what it paid, and the price is where the trade left it (property)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            who: fc.nat({ max: 1 }),
            side: fc.constantFrom<Side>('yes', 'no'),
            shares: fc.oneof(
              fc.integer({ min: 10_000, max: 5_000_000 }),
              fc.integer({ min: 5_000_000, max: 90_000_000 }),
            ),
          }),
          { minLength: 2, maxLength: 8 },
        ),
        async (buys) => {
          const creator = await newTrader('creator');
          const people = [await newTrader('p0'), await newTrader('p1')];
          const m = await makeMarket(creator.id, nextName('conserved'));
          const maker = await makerOf(m);
          const [market] = await db.select().from(markets).where(eq(markets.id, m.marketId));
          const total = await totalBalance();
          let redeemed = 0n;
          for (const b of buys) {
            const who = people[b.who];
            const [makerBefore, whoBefore] = [await balanceOf(maker), await balanceOf(who.id)];
            const fill = await buy(who.id, m, b.side, BigInt(b.shares)).catch((err: { code?: string }) => {
              if (err.code === 'invalid_size') return null;
              throw err;
            });
            if (!fill) continue;
            redeemed += fill.redeemPayoutMicro;
            // The maker and the account swap the cost, less what the pairs paid: money neither made nor lost.
            expect((await balanceOf(maker)) - makerBefore).toBe(fill.costMicro - fill.redeemPayoutMicro);
            expect((await balanceOf(who.id)) - whoBefore).toBe(-fill.costMicro + fill.redeemPayoutMicro);
            expect(await totalBalance()).toBe(total);
            // Nobody holds a pair, and the market's count is what its holders hold.
            for (const p of people) expect(Math.min(...Object.values(await held(p.id, m)).map(Number))).toBe(0);
            // The price after the redeem is the price the trade left (the redeem does not move it).
            const idx = b.side === 'yes' ? 0 : 1;
            const shown = prices((await sharesOf(m)).map(microToFloat), market.b)[idx];
            expect(Math.abs(shown - fill.priceAfter)).toBeLessThan(1e-9);
          }
          const report = await checkMoney(db);
          expect(report.problems).toEqual([]);
          const rows = await db
            .select()
            .from(ledgerEntries)
            .where(and(eq(ledgerEntries.marketId, m.marketId), eq(ledgerEntries.reason, 'redeem')));
          expect(rows.reduce((sum, r) => sum + r.deltaMicro, 0n)).toBe(0n);
          expect(rows.filter((r) => r.deltaMicro > 0n).reduce((sum, r) => sum + r.deltaMicro, 0n)).toBe(redeemed);
        },
      ),
      { numRuns: RUNS },
    );
  }, 240_000);

  it('F-218-broke: an account with no cash can close what it holds by buying the other side, as it could by selling', async () => {
    const creator = await newTrader('creator');
    const alice = await newTrader('alice');
    const bob = await newTrader('bob', 0n);
    const m = await makeMarket(creator.id, nextName('broke'));
    await buy(alice.id, m, 'yes', 50n * M);
    // All she has left goes to bob, but 1 micro-unit.
    await drain(alice.id, bob.id, (await balanceOf(alice.id)) - 1n);
    expect(await balanceOf(alice.id)).toBe(1n);

    // The cost of 20 NO is far above 1, and the pairs it closes pay 20: it goes through, as the sale would.
    const closed = await buy(alice.id, m, 'no', 20n * M);
    expect(closed.costMicro).toBeGreaterThan(1n);
    expect(closed.balanceAfterMicro).toBe(1n - closed.costMicro + 20n * M);
    // More NO than the YES held covers is refused, and what the pairs pay is in its reasons.
    const refused = await buy(alice.id, m, 'no', 500n * M).then(
      () => null,
      (err: unknown) => err,
    );
    expect(refused).toBeInstanceOf(EngineError);
    expect((refused as EngineError).code).toBe('insufficient_balance');
    expect((refused as EngineError).details).toMatchObject({ redeemMicro: (30n * M).toString() });
    expect(await held(alice.id, m)).toEqual({ yes: 30n * M, no: 0n });
  });
});

describe('an account that redeemed, when its market ends (issue #218)', () => {
  /** alice buys 50 YES then 30 NO (30 pairs closed, 20 YES left); bob buys 20 NO. */
  async function scenario(prefix: string) {
    const creator = await newTrader('creator');
    const [alice, bob] = [await newTrader('alice'), await newTrader('bob')];
    const m = await makeMarket(creator.id, nextName(prefix));
    const starts = {
      creator: await balanceOf(creator.id),
      alice: await balanceOf(alice.id),
      bob: await balanceOf(bob.id),
    };
    const costs = [
      await buy(alice.id, m, 'yes', 50n * M),
      await buy(alice.id, m, 'no', 30n * M),
      await buy(bob.id, m, 'no', 20n * M),
    ];
    expect(costs[1].redeemedPairsMicro).toBe(30n * M);
    return { creator, alice, bob, m, starts, costs };
  }

  it('F-218-void: a void gives back what each paid net of what the pairs paid it, and the treasury is not needed', async () => {
    const { creator, alice, bob, m, starts } = await scenario('void');
    const total = await totalBalance();
    const boss = await admin();
    // No shortfall is accepted: a void that paid the redeemed pairs back again would need the treasury and refuse.
    const voided = await voidMarket(m.marketId, boss.id, 'a reason', db, 0n);
    expect(voided.shortfallMicro).toBe(0n);
    expect(await balanceOf(creator.id)).toBe(starts.creator + m.collateralMicro);
    expect(await balanceOf(alice.id)).toBe(starts.alice);
    expect(await balanceOf(bob.id)).toBe(starts.bob);
    expect(await balanceOf(await makerOf(m))).toBe(0n);
    expect(await totalBalance()).toBe(total);
    expect(await held(alice.id, m)).toEqual({ yes: 0n, no: 0n });
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-218-resolve: a resolution pays the shares the account still holds, and the pairs were paid when they closed', async () => {
    for (const verdict of ['yes', 'no'] as const) {
      const { creator, alice, bob, m, starts, costs } = await scenario(`resolve-${verdict}`);
      const total = await totalBalance();
      const maker = await makerOf(m);
      const makerBefore = await balanceOf(maker);
      expect(await resolve(m.marketId, verdict, null, db)).toBe(true);

      // alice holds 20 YES, bob 20 NO: the winners get 1 for each share, the losers nothing, and the pool pays no more.
      const alicePaid = verdict === 'yes' ? 20n * M : 0n;
      const bobPaid = verdict === 'no' ? 20n * M : 0n;
      expect(await balanceOf(alice.id)).toBe(
        starts.alice - costs[0].costMicro - costs[1].costMicro + 30n * M + alicePaid,
      );
      expect(await balanceOf(bob.id)).toBe(starts.bob - costs[2].costMicro + bobPaid);
      // The rest of the pool goes back to the creator, who paid its collateral in.
      expect(await balanceOf(creator.id)).toBe(starts.creator + makerBefore - 20n * M);
      expect(await balanceOf(maker)).toBe(0n);
      expect(await totalBalance()).toBe(total);
      expect((await checkMoney(db)).problems).toEqual([]);
    }
  });

  it('F-218-views: positions show no pair and the cost of what is left; settlements and profile show what was held when it resolved', async () => {
    const { creator, alice, m, costs } = await scenario('views');
    // 20 YES left of 50, at what is left of the 50's cost after the 30 closed took their part of it (a share rounded down).
    const open = await accountPositions(alice.id, db);
    expect(open).toHaveLength(1);
    expect([open[0].outcome, open[0].sharesMicro]).toEqual(['yes', 20n * M]);
    expect(open[0].costBasisMicro).toBe(costs[0].costMicro - (costs[0].costMicro * 30n) / 50n);

    await resolve(m.marketId, 'yes', null, db);
    const settled = await accountSettlements(alice.id, { limit: 10 }, db);
    expect(settled.items).toHaveLength(1);
    const [row] = settled.items;
    expect(row.positions.map((p) => [p.outcome, p.sharesMicro, p.payoutMicro])).toEqual([['yes', 20n * M, 20n * M]]);
    // What the market paid it is what the shares left pay: the pairs were paid earlier.
    expect(row.paidMicro).toBe(20n * M);
    expect(row.collateral).toBeNull();
    const creators = await accountSettlements(creator.id, { limit: 10 }, db);
    // The creator holds nothing, and what came back to it is whole: the pool less what it paid out.
    expect(creators.items[0].positions).toEqual([]);
    expect(creators.items[0].collateral!.returnedMicro).toBe(creators.items[0].paidMicro);
    expect(creators.items[0].collateral!.returnedMicro).toBeGreaterThan(0n);
    const profile = await profilePositions(alice.id, db);
    expect(profile.open).toEqual([]);
    expect(profile.resolved.flatMap((g) => g.positions).map((p) => [p.outcome, p.sharesMicro, p.payoutMicro])).toEqual([
      ['yes', 20n * M, 20n * M],
    ]);
  });

  it('F-218-positions-rows: after a redeem a position row never holds the other side, and a close leaves the pair’s rows at 0', async () => {
    const creator = await newTrader('creator');
    const alice = await newTrader('alice');
    const m = await makeMarket(creator.id, nextName('rows'));
    await buy(alice.id, m, 'yes', 7n * M);
    await buy(alice.id, m, 'no', 7n * M);
    const rows = await db
      .select()
      .from(positions)
      .where(and(eq(positions.accountId, alice.id), inArray(positions.outcomeId, [m.yes, m.no])));
    expect(rows.map((r) => r.sharesMicro)).toEqual([0n, 0n]);
    expect(await accountPositions(alice.id, db)).toEqual([]);
  });
});

// Last in the file: it writes the state of before the rule by hand, which the money check would call wrong.
describe('an account that held a pair from before (issue #218)', () => {
  it('F-218-legacy: a pair held from before pairs were redeemed is closed by the account’s next order, a sale too', async () => {
    const creator = await newTrader('creator');
    const alice = await newTrader('alice');
    const m = await makeMarket(creator.id, nextName('legacy'));
    await buy(alice.id, m, 'yes', 10n * M);
    // Raw state as it was before: 6 NO held with the 10 YES (the pool is not made to match: this test does not check it).
    await db.insert(positions).values({ accountId: alice.id, outcomeId: m.no, sharesMicro: 6n * M });
    await db
      .update(outcomes)
      .set({ sharesMicro: 6n * M })
      .where(eq(outcomes.id, m.no));

    const sale = await sell(alice.id, m, 'yes', 2n * M);
    // 8 YES and 6 NO were left: 6 pairs, paid 6.
    expect([sale.redeemedPairsMicro, sale.positionAfterMicro]).toEqual([6n * M, 2n * M]);
    expect(await held(alice.id, m)).toEqual({ yes: 2n * M, no: 0n });
    expect(await sharesOf(m)).toEqual([2n * M, 0n]);
  });
});
