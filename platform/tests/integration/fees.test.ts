import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, ledgerEntries, markets, orders, settings } from '@/db/schema';
import { quote, resolve, trade, voidMarket } from '@/server/engine';
import { checkMoney } from '@/server/money-check';
import { CREATOR_FEE_SHARE_BPS_KEY, TRADE_FEE_BPS_KEY } from '@/server/settings';
import { api, personWithToken } from './api-client';
import {
  balanceOf,
  closePool,
  db,
  givenGiftTreasury,
  makeMarket,
  makeTrader,
  resetDatabase,
  totalBalance,
} from './helpers';

/**
 * Issue #408: the trade fee. `f · min(a, 1 − a) · shares` on the cash of a trade, on top of a buy's cost and out of a
 * sell's proceeds, into the market's pot; at the end the creator is repaid its loss from the pot and gets its share of
 * the rest, the treasury the remainder; a void gives every fee back. The property tests of every step, for every maker
 * and fee, are `money-model.test.ts`; these are the cases by name, with numbers.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const MAX = 10n ** 15n;
const K = 100_000_000n;
const M = 1_000_000n;

async function configure(feeBps: number, shareBps = 0): Promise<void> {
  for (const [key, value] of [
    [TRADE_FEE_BPS_KEY, feeBps],
    [CREATOR_FEE_SHARE_BPS_KEY, shareBps],
  ] as const) {
    await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  }
}

/** The fee by the rule, written again here: basis points of the smaller of the cash and what it falls short of paying. */
function feeOf(shares: bigint, cost: bigint, bps: bigint): bigint {
  const cash = cost < 0n ? -cost : cost;
  const size = shares < 0n ? -shares : shares;
  const base = cash < size - cash ? cash : size - cash;
  return (bps * base + 9_999n) / 10_000n;
}

const marketRow = async (id: string) => (await db.select().from(markets).where(eq(markets.id, id)))[0];
const treasuryBalance = async () =>
  (await db.select().from(accounts).where(eq(accounts.handle, 'house:treasury')))[0]?.balanceMicro ?? 0n;

async function expectBooksAdd(granted: bigint): Promise<void> {
  const report = await checkMoney(db);
  expect(report.problems).toEqual([]);
  expect(await totalBalance()).toBe(granted);
}

describe('the trade fee (issue #408)', () => {
  it('F-408-fee-trade: a buy pays the fee on top, a sell loses it from its proceeds, both go into the pot, and the price does not know', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const m = await makeMarket(creator.id, 'fee-trade');
    const granted = await totalBalance();

    // Without a fee, the order costs this; with 1%, the same cost and the fee on top.
    const bare = await quote(m.marketId, m.yes, 10n * M, db, alice.id);
    expect(bare.feeMicro).toBe(0n);
    await configure(100);
    const asked = await quote(m.marketId, m.yes, 10n * M, db, alice.id);
    expect(asked.costMicro).toBe(bare.costMicro);
    expect([asked.priceBefore, asked.priceAfter]).toEqual([bare.priceBefore, bare.priceAfter]);
    const fee = feeOf(10n * M, asked.costMicro, 100n);
    expect(asked.feeMicro).toBe(fee);
    expect(fee).toBeGreaterThan(0n);
    // At price 0.5 it is 1% of about 4.7 credits of the 10 shares' shortfall: tens of thousands of micro-units.
    expect(fee).toBeLessThan(asked.costMicro / 50n);

    const fill = await trade(alice.id, m.marketId, m.yes, 10n * M, asked.costMicro, null, db);
    expect(fill.costMicro).toBe(asked.costMicro);
    expect(fill.feeMicro).toBe(fee);
    expect([fill.priceBefore, fill.priceAfter]).toEqual([asked.priceBefore, asked.priceAfter]);
    expect(await balanceOf(alice.id)).toBe(1000n * M - fill.costMicro - fee);
    expect(fill.balanceAfterMicro).toBe(await balanceOf(alice.id));
    // The maker holds K and the cost, and the fee beside them, in the pot, which the market counts apart.
    const afterBuy = await marketRow(m.marketId);
    expect(afterBuy.feePotMicro).toBe(fee);
    expect(await balanceOf(afterBuy.makerAccountId)).toBe(K + fill.costMicro + fee);
    const [order] = await db.select().from(orders).where(eq(orders.id, fill.orderId));
    expect(order.feeMicro).toBe(fee);
    // Two ledger rows, one pair, on top of the two of the trade.
    const rows = await db
      .select()
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.orderId, fill.orderId), eq(ledgerEntries.reason, 'fee')));
    expect(rows.map((r) => r.deltaMicro).sort()).toEqual([-fee, fee].sort());
    expect(rows.find((r) => r.deltaMicro < 0n)?.accountId).toBe(alice.id);
    expect(rows.find((r) => r.deltaMicro > 0n)?.accountId).toBe(afterBuy.makerAccountId);

    // A sell: the fee comes out of what it receives.
    const before = await balanceOf(alice.id);
    const sold = await trade(alice.id, m.marketId, m.yes, -4n * M, MAX, null, db);
    const sellFee = feeOf(-4n * M, sold.costMicro, 100n);
    expect(sold.costMicro).toBeLessThan(0n);
    expect(sold.feeMicro).toBe(sellFee);
    expect(await balanceOf(alice.id)).toBe(before - sold.costMicro - sellFee);
    expect(-sold.costMicro).toBeGreaterThan(sellFee);
    expect((await marketRow(m.marketId)).feePotMicro).toBe(fee + sellFee);
    await expectBooksAdd(granted);

    // The price is the market maker's alone: the same orders at no fee leave the same state.
    const twin = await makeMarket(creator.id, 'fee-trade-twin');
    await configure(0);
    const first = await trade(alice.id, twin.marketId, twin.yes, 10n * M, MAX, null, db);
    const second = await trade(alice.id, twin.marketId, twin.yes, -4n * M, MAX, null, db);
    expect([first.costMicro, first.priceAfter]).toEqual([fill.costMicro, fill.priceAfter]);
    expect([second.costMicro, second.priceAfter]).toEqual([sold.costMicro, sold.priceAfter]);
    expect(first.feeMicro + second.feeMicro).toBe(0n);
  });

  it('F-408-fee-limit: the cost limit is for the trade alone, the fee is on top, and an account must hold both', async () => {
    const creator = await makeTrader('creator');
    const m = await makeMarket(creator.id, 'fee-limit');
    await configure(250);
    const asked = await quote(m.marketId, m.yes, 20n * M, db);
    const fee = feeOf(20n * M, asked.costMicro, 250n);
    expect(asked.feeMicro).toBe(fee);

    // One micro-unit short of cost and fee: refused, saying what it needs, and nothing moved.
    const poor = await makeTrader('poor', asked.costMicro + fee - 1n);
    await expect(trade(poor.id, m.marketId, m.yes, 20n * M, asked.costMicro, null, db)).rejects.toMatchObject({
      code: 'insufficient_balance',
      details: { costMicro: (asked.costMicro + fee).toString(), feeMicro: fee.toString() },
    });
    expect(await balanceOf(poor.id)).toBe(asked.costMicro + fee - 1n);
    expect((await marketRow(m.marketId)).feePotMicro).toBe(0n);

    // Exactly enough: the limit of the quoted cost passes, and the account is left with nothing.
    const exact = await makeTrader('exact', asked.costMicro + fee);
    const fill = await trade(exact.id, m.marketId, m.yes, 20n * M, asked.costMicro, null, db);
    expect(fill.feeMicro).toBe(fee);
    expect(await balanceOf(exact.id)).toBe(0n);
    // A limit under the cost is still the slippage it was.
    const other = await makeTrader('other');
    await expect(trade(other.id, m.marketId, m.yes, 20n * M, 1n, null, db)).rejects.toMatchObject({
      code: 'slippage_exceeded',
    });
    // With nothing left, a sell still goes through: its fee comes out of its proceeds.
    const sold = await trade(exact.id, m.marketId, m.yes, -20n * M, MAX, null, db);
    expect(sold.balanceAfterMicro).toBe(-sold.costMicro - sold.feeMicro);
    expect(sold.balanceAfterMicro).toBeGreaterThan(0n);
  });

  it('F-408-fee-redeem: closing a pair costs the pairs nothing, and the same to leave a position either way', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    await configure(100);
    // Two markets in the same state, alice holding 10 YES in each: in one she sells 4, in the other she buys 4 NO.
    const sell = await makeMarket(creator.id, 'redeem-sell');
    const close = await makeMarket(creator.id, 'redeem-close');
    for (const m of [sell, close]) await trade(alice.id, m.marketId, m.yes, 10n * M, MAX, null, db);
    const [bought] = await db.select().from(orders).where(eq(orders.marketId, close.marketId));
    const start = await balanceOf(alice.id);

    const sold = await trade(alice.id, sell.marketId, sell.yes, -4n * M, MAX, null, db);
    const afterSell = await balanceOf(alice.id);
    expect(afterSell - start).toBe(-sold.costMicro - sold.feeMicro);

    const closed = await trade(alice.id, close.marketId, close.no, 4n * M, MAX, null, db);
    // The pairs pay exactly 1 each and the order has no fee of theirs.
    expect(closed.redeemedPairsMicro).toBe(4n * M);
    expect(closed.redeemPayoutMicro).toBe(4n * M);
    expect(closed.feeMicro).toBe(feeOf(4n * M, closed.costMicro, 100n));
    const gain = (await balanceOf(alice.id)) - afterSell;
    expect(gain).toBe(-closed.costMicro - closed.feeMicro + 4n * M);
    // Selling the 4 and buying the 4 NO that close them leave the same cash to within the rounding of the two costs.
    const difference = gain - (afterSell - start);
    expect(difference >= -3n && difference <= 3n).toBe(true);
    // And the redeem did not add to the pot: only the fee of the NO trade did.
    expect((await marketRow(close.marketId)).feePotMicro).toBe(bought.feeMicro + closed.feeMicro);
    expect(bought.feeMicro).toBe(feeOf(10n * M, bought.costMicro, 100n));
  });

  it('F-408-fee-resolve-loss-kept: traders who lose leave the creator more than its collateral: it keeps it all, the fees go to the treasury', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const m = await makeMarket(creator.id, 'resolve-kept');
    await configure(100, 0);
    const granted = await totalBalance();
    const fill = await trade(alice.id, m.marketId, m.yes, 20n * M, MAX, null, db);
    const pot = (await marketRow(m.marketId)).feePotMicro;
    expect(pot).toBe(fill.feeMicro);
    expect(await resolve(m.marketId, 'no', null, db)).toBe(true);
    // The maker had K plus alice's cost: the creator gets all of that, and the whole pot is the platform's.
    expect(await balanceOf(creator.id)).toBe(1000n * M + fill.costMicro);
    expect(await treasuryBalance()).toBe(pot);
    expect(await balanceOf(alice.id)).toBe(1000n * M - fill.costMicro - fill.feeMicro);
    const after = await marketRow(m.marketId);
    expect([after.feePotMicro, await balanceOf(after.makerAccountId)]).toEqual([0n, 0n]);
    await expectBooksAdd(granted);
  });

  it('F-408-fee-resolve-repaid: when the market lost, the fees repay the creator up to its collateral, and no more', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const m = await makeMarket(creator.id, 'resolve-repaid');
    await configure(100, 0);
    const granted = await totalBalance();
    const fill = await trade(alice.id, m.marketId, m.yes, 100n * M, MAX, null, db);
    const pot = fill.feeMicro;
    // Alice's 100 YES win and cost her less: the maker is short of K by what she gains.
    const loss = 100n * M - fill.costMicro;
    expect(pot).toBeLessThan(loss);
    expect(await resolve(m.marketId, 'yes', null, db)).toBe(true);
    // Creator: K back less the loss, plus the whole pot (all of it repays); nothing for the treasury.
    expect(await balanceOf(creator.id)).toBe(1000n * M - loss + pot);
    expect(await treasuryBalance()).toBe(0n);
    expect(await balanceOf(alice.id)).toBe(1000n * M + loss - pot);
    await expectBooksAdd(granted);
  });

  it('F-408-fee-resolve-share: with a share, the creator gets that part of the fees left after its loss is repaid, the treasury the rest', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    await configure(500, 5000);
    const m = await makeMarket(creator.id, 'resolve-share');
    const granted = await totalBalance();
    // Round trips leave the maker's pool where it started and the pot full of fees.
    for (let i = 0; i < 4; i += 1) {
      await trade(alice.id, m.marketId, m.yes, 50n * M, MAX, null, db);
      await trade(alice.id, m.marketId, m.yes, -50n * M, MAX, null, db);
    }
    const open = await marketRow(m.marketId);
    expect(open.creatorFeeShareBps).toBe(5000);
    const pot = open.feePotMicro;
    expect(pot).toBeGreaterThan(5n * M);
    const remainder = (await balanceOf(open.makerAccountId)) - pot;
    expect(remainder).toBeGreaterThanOrEqual(K);
    expect(await resolve(m.marketId, 'no', null, db)).toBe(true);
    // The loss to repay is none (the pool is whole), so half of the whole pot is the creator's, rounded down.
    const share = pot / 2n;
    expect(await balanceOf(creator.id)).toBe(1000n * M - K + remainder + share);
    expect(await treasuryBalance()).toBe(pot - share);
    await expectBooksAdd(granted);
  });

  it('F-408-fee-gift: a market the treasury funded (a free creation, #381) pays its remainder and its fees to the treasury, not to its creator; a void gives every fee back', async () => {
    const creator = await makeTrader('creator', undefined, 1);
    const alice = await makeTrader('alice');
    await givenGiftTreasury(2n);
    await configure(500, 5000);
    const m = await makeMarket(creator.id, 'gift-fees');
    const opened = await marketRow(m.marketId);
    expect(opened.collateralSponsorId).not.toBeNull();
    expect(await balanceOf(creator.id)).toBe(1000n * M);
    const granted = await totalBalance();
    for (let i = 0; i < 4; i += 1) {
      await trade(alice.id, m.marketId, m.yes, 50n * M, MAX, null, db);
      await trade(alice.id, m.marketId, m.yes, -50n * M, MAX, null, db);
    }
    const pot = (await marketRow(m.marketId)).feePotMicro;
    expect(pot).toBeGreaterThan(5n * M);
    const treasuryBefore = await treasuryBalance();
    const remainder = (await balanceOf(opened.makerAccountId)) - pot;
    expect(await resolve(m.marketId, 'no', null, db)).toBe(true);
    // The creator paid nothing and is paid nothing: the funder gets the remainder and all of the pot.
    expect(await balanceOf(creator.id)).toBe(1000n * M);
    expect(await treasuryBalance()).toBe(treasuryBefore + remainder + pot);
    await expectBooksAdd(granted);
  });

  it('F-408-fee-gift-void: voiding a market the treasury funded gives the treasury its collateral and every trader its fees back', async () => {
    const creator = await makeTrader('creator', undefined, 1);
    const alice = await makeTrader('alice');
    const admin = await makeTrader('admin', 0n);
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.id));
    await givenGiftTreasury(2n);
    await configure(500, 5000);
    const m = await makeMarket(creator.id, 'gift-void');
    const granted = await totalBalance();
    const treasuryBefore = await treasuryBalance();
    await trade(alice.id, m.marketId, m.yes, 50n * M, MAX, null, db);
    await trade(alice.id, m.marketId, m.yes, -20n * M, MAX, null, db);
    await voidMarket(m.marketId, admin.id, 'test', db);
    expect(await balanceOf(alice.id)).toBe(1000n * M);
    expect(await balanceOf(creator.id)).toBe(1000n * M);
    expect(await treasuryBalance()).toBe(treasuryBefore + K);
    await expectBooksAdd(granted);
  });

  it('F-408-fee-resolve-share-after-loss: the fees repay the loss first, and only what is left is shared', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const bob = await makeTrader('bob');
    await configure(500, 2500);
    const m = await makeMarket(creator.id, 'resolve-share-loss');
    const granted = await totalBalance();
    // Alice's round trips fill the pot; bob's 10 YES then win a little from the maker.
    for (let i = 0; i < 4; i += 1) {
      await trade(alice.id, m.marketId, m.yes, 50n * M, MAX, null, db);
      await trade(alice.id, m.marketId, m.yes, -50n * M, MAX, null, db);
    }
    await trade(bob.id, m.marketId, m.yes, 10n * M, MAX, null, db);
    const open = await marketRow(m.marketId);
    const pot = open.feePotMicro;
    const remainderBefore = (await balanceOf(open.makerAccountId)) - pot;
    // YES wins: bob is paid 10; the maker's remainder is K plus what traders paid it less that.
    const remainder = remainderBefore - 10n * M;
    const loss = K > remainder ? K - remainder : 0n;
    expect(loss).toBeGreaterThan(0n);
    expect(loss).toBeLessThan(pot);
    const used = loss;
    const share = ((pot - used) * 2500n) / 10_000n;
    const creatorBefore = await balanceOf(creator.id);
    expect(await resolve(m.marketId, 'yes', null, db)).toBe(true);
    expect((await balanceOf(creator.id)) - creatorBefore).toBe(remainder + used + share);
    expect(await treasuryBalance()).toBe(pot - used - share);
    await expectBooksAdd(granted);
  });

  it('F-408-fee-creator-alone: a creator trading alone in its own market ends with what it began with less the fees, plus its share of them: never more', async () => {
    for (const [bps, share] of [
      [100, 0],
      [500, 0],
      [500, 5000],
    ] as const) {
      await resetDatabase();
      await configure(bps, share);
      const creator = await makeTrader('alone');
      const start = await balanceOf(creator.id);
      const m = await makeMarket(creator.id, 'alone');
      const granted = await totalBalance();
      let fees = 0n;
      for (let i = 0; i < 3; i += 1) {
        fees += (await trade(creator.id, m.marketId, m.yes, 40n * M, MAX, null, db)).feeMicro;
        fees += (await trade(creator.id, m.marketId, m.yes, -40n * M, MAX, null, db)).feeMicro;
      }
      expect(fees).toBeGreaterThan(0n);
      expect(await resolve(m.marketId, 'no', null, db)).toBe(true);
      // All sold back: the maker holds K and the rounding, so there is no loss to repay, and what comes back to the
      // creator is its share of the pot, floored once; the rest of the pot is the treasury's. The rounding the maker
      // kept comes back to it with the remainder.
      const back = (fees * BigInt(share)) / 10_000n;
      const label = `${bps} bps, share ${share}`;
      expect(await balanceOf(creator.id), label).toBe(start - fees + back);
      expect(await treasuryBalance(), label).toBe(fees - back);
      expect((await marketRow(m.marketId)).feePotMicro, label).toBe(0n);
      await expectBooksAdd(granted);
    }
  });

  it('F-408-fee-share-at-open: a market keeps the share it opened with, and the new default opens the next one', async () => {
    const creator = await makeTrader('creator');
    await configure(100, 3000);
    const first = await makeMarket(creator.id, 'share-first');
    await configure(100, 1000);
    const second = await makeMarket(creator.id, 'share-second');
    await configure(100, 0);
    const third = await makeMarket(creator.id, 'share-third');
    expect(
      await Promise.all([first, second, third].map(async (m) => (await marketRow(m.marketId)).creatorFeeShareBps)),
    ).toEqual([3000, 1000, 0]);
    const view = await api('GET', `/markets/${first.marketId}`);
    expect([view.body.creatorFeeShareBps, view.body.maker]).toEqual([3000, 'lmsr']);
  });

  it('F-408-fee-void: a void gives every account its cost and its fee back, and no fee is kept', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const bob = await makeTrader('bob');
    const admin = await makeTrader('admin', 0n);
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.id));
    await configure(300, 5000);
    const m = await makeMarket(creator.id, 'void-fees');
    const granted = await totalBalance();
    await trade(alice.id, m.marketId, m.yes, 40n * M, MAX, null, db);
    await trade(bob.id, m.marketId, m.no, 25n * M, MAX, null, db);
    await trade(alice.id, m.marketId, m.yes, -15n * M, MAX, null, db);
    await trade(alice.id, m.marketId, m.no, 10n * M, MAX, null, db);
    await trade(creator.id, m.marketId, m.yes, 5n * M, MAX, null, db);
    expect((await marketRow(m.marketId)).feePotMicro).toBeGreaterThan(0n);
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

  it('F-408-fee-replay: a retry returns the fill as it was, fee included, whatever the fee is now', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const m = await makeMarket(creator.id, 'fee-replay');
    await configure(100);
    const first = await trade(alice.id, m.marketId, m.yes, 5n * M, MAX, 'key-1', db);
    expect(first.feeMicro).toBeGreaterThan(0n);
    await configure(500);
    const again = await trade(alice.id, m.marketId, m.yes, 5n * M, MAX, 'key-1', db);
    expect([again.replayed, again.feeMicro, again.costMicro]).toEqual([true, first.feeMicro, first.costMicro]);
    expect((await marketRow(m.marketId)).feePotMicro).toBe(first.feeMicro);
    // The next order pays the fee as it is now.
    const next = await trade(alice.id, m.marketId, m.no, 1n * M, MAX, null, db);
    expect(next.feeMicro).toBe(feeOf(1n * M, next.costMicro, 500n));
  });

  it('F-408-fee-api: the quote, the fill, the order record and the market say the fee, the maker and the share', async () => {
    const alice = await personWithToken('alice');
    const creator = await makeTrader('creator');
    await configure(100, 2000);
    const m = await makeMarket(creator.id, 'fee-api');
    const token = alice.token;
    const start = await balanceOf(alice.account.id);
    const body = { outcome: 'yes', sharesMicro: '8000000' };
    const asked = await api('POST', `/markets/${m.marketId}/quote`, { token, body });
    expect(asked.status).toBe(200);
    expect(asked.body.feeMicro).toBe(feeOf(8n * M, BigInt(asked.body.costMicro), 100n).toString());
    const anonymous = await api('POST', `/markets/${m.marketId}/quote`, { body });
    expect(anonymous.body.feeMicro).toBe(asked.body.feeMicro);
    const fill = await api('POST', `/markets/${m.marketId}/orders`, {
      token,
      body: { ...body, maxCostMicro: asked.body.costMicro },
    });
    expect(fill.status).toBe(201);
    expect(fill.body.feeMicro).toBe(asked.body.feeMicro);
    expect(BigInt(fill.body.balanceAfterMicro)).toBe(start - BigInt(fill.body.costMicro) - BigInt(fill.body.feeMicro));
    const mine = await api('GET', '/me/orders', { token });
    expect(mine.body.items[0].feeMicro).toBe(asked.body.feeMicro);
    const view = await api('GET', `/markets/${m.marketId}`);
    expect([view.body.maker, view.body.creatorFeeShareBps]).toEqual(['lmsr', 2000]);
    // The positions' cost basis is what the account put in, fee included.
    const positions = await api('GET', '/me/positions', { token });
    expect(positions.body.items[0].costBasisMicro).toBe(
      (BigInt(fill.body.costMicro) + BigInt(fill.body.feeMicro)).toString(),
    );
  });

  it('F-408-fee-openapi: the Quote, the Fill and the order list describe the fee, and the Market its maker and share', async () => {
    const doc = (await api('GET', '/openapi.json')).body;
    for (const name of ['Quote', 'Fill']) {
      expect(doc.components.schemas[name].properties.feeMicro.description).toContain('trade fee');
      expect(doc.components.schemas[name].required).toContain('feeMicro');
    }
    expect(JSON.stringify(doc.components.schemas.Orders)).toContain('feeMicro');
    const market = doc.components.schemas.Market.properties;
    expect(market.maker.description).toContain('market maker');
    expect(market.creatorFeeShareBps.description).toContain('basis points');
  });
});
