import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, markets } from '@/db/schema';
import { previewVoid, quote, resolve, trade, voidMarket } from '@/server/engine';
import { balanceOf, closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

/**
 * Issue #408: the LMSR moved behind the maker interface (`server/makers/`) without a change in behaviour. The numbers
 * here were taken from the engine BEFORE the move (the code of #218/#386), with the fee at 0 (its default): the same
 * orders must still cost, move and pay exactly the same micro-units. If one changes, the move changed the market.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const MAX = 10n ** 15n;

describe('the LMSR behind the maker interface (issue #408)', () => {
  it('F-408-parity-trades: a fixed run of orders costs, moves and prices exactly as before', async () => {
    const c = await makeTrader('c');
    const a = await makeTrader('a');
    const b = await makeTrader('b');
    const m = await makeMarket(c.id, 'g1');
    const [opened] = await db.select().from(markets).where(eq(markets.id, m.marketId));
    expect(opened.b).toBe(144269504.08889633);
    expect(opened.headline).toBe(0.5);
    expect(await balanceOf(opened.makerAccountId)).toBe(100_000_000n);

    const who = { a, b, c };
    const expected: [keyof typeof who, 'yes' | 'no', bigint, bigint, number, number, bigint, bigint, bigint][] = [
      // who, side, shares, cost, price before, price after, pairs redeemed, balance after, position after
      ['a', 'yes', 60_000_000n, 33_096_939n, 0.5, 0.6024989407343608, 0n, 966_903_061n, 60_000_000n],
      ['b', 'no', 25_000_000n, 10_461_850n, 0.39750105926563917, 0.4396453486397388, 0n, 989_538_150n, 25_000_000n],
      ['a', 'yes', -20_000_000n, -10_863_929n, 0.5603546513602612, 0.5259696287604225, 0n, 977_766_990n, 40_000_000n],
      [
        'b',
        'yes',
        30_000_000n,
        16_552_603n,
        0.5259696287604225,
        0.5773529224005067,
        25_000_000n,
        997_985_547n,
        5_000_000n,
      ],
      ['c', 'yes', 10_000_000n, 5_857_782n, 0.5773529224005067, 0.5941699585994972, 0n, 894_142_218n, 10_000_000n],
      ['b', 'no', 1_500n, 609n, 0.40583004140050283, 0.40583254850264316, 1_500n, 997_986_438n, 0n],
      [
        'a',
        'no',
        400_000_000n,
        282_527_444n,
        0.40583254850264316,
        0.9161667106283693,
        40_000_000n,
        735_239_546n,
        360_000_000n,
      ],
    ];
    for (const [name, side, shares, cost, before, after, pairs, balance, position] of expected) {
      const outcome = side === 'yes' ? m.yes : m.no;
      const asked = await quote(m.marketId, outcome, shares, db, who[name].id);
      const fill = await trade(who[name].id, m.marketId, outcome, shares, MAX, null, db);
      const label = `${name} ${side} ${shares}`;
      expect(asked.costMicro, label).toBe(cost);
      expect(fill.costMicro, label).toBe(cost);
      expect(fill.priceBefore, label).toBeCloseTo(before, 14);
      expect(fill.priceAfter, label).toBeCloseTo(after, 14);
      expect(fill.redeemedPairsMicro, label).toBe(pairs);
      expect(fill.balanceAfterMicro, label).toBe(balance);
      expect(fill.positionAfterMicro, label).toBe(position);
    }
    const [now] = await db.select().from(markets).where(eq(markets.id, m.marketId));
    expect(now.headline).toBeCloseTo(0.08383328937163065, 14);
    expect(await balanceOf(now.makerAccountId)).toBe(372_631_798n);
    expect(await balanceOf(a.id)).toBe(735_239_546n);
    expect(await balanceOf(b.id)).toBe(997_986_438n);
    expect(await balanceOf(c.id)).toBe(894_142_218n);

    // Resolved YES: every winning share pays 1, the creator gets what the maker has left.
    await resolve(m.marketId, 'yes', null, db);
    expect(await balanceOf(a.id)).toBe(735_239_546n);
    expect(await balanceOf(b.id)).toBe(1_002_984_938n);
    expect(await balanceOf(c.id)).toBe(1_261_775_516n);
    expect(await balanceOf(now.makerAccountId)).toBe(0n);
  });

  it('F-408-parity-void: a void gives back the same refunds, and the creator the same', async () => {
    const c = await makeTrader('c');
    const a = await makeTrader('a');
    const b = await makeTrader('b');
    const m = await makeMarket(c.id, 'g2');
    await trade(a.id, m.marketId, m.yes, 50_000_000n, MAX, null, db);
    await trade(b.id, m.marketId, m.no, 20_000_000n, MAX, null, db);
    await trade(a.id, m.marketId, m.yes, -10_000_000n, MAX, null, db);
    const [admin] = await db.insert(accounts).values({ handle: 'adm', displayName: 'adm', isAdmin: true }).returning();
    const plan = await previewVoid(m.marketId, admin.id, db);
    expect(plan.refunds.map((r) => [r.handle, r.refundMicro]).sort()).toEqual([
      ['a', 21_723_238n],
      ['b', 8_623_060n],
    ]);
    expect([plan.creatorMicro, plan.shortfallMicro, plan.makerMicro]).toEqual([100_000_000n, 0n, 130_346_298n]);
    const before = { a: await balanceOf(a.id), b: await balanceOf(b.id) };
    await voidMarket(m.marketId, admin.id, 'x', db);
    expect(await balanceOf(a.id)).toBe(before.a + 21_723_238n);
    expect(await balanceOf(b.id)).toBe(before.b + 8_623_060n);
    expect(await balanceOf(c.id)).toBe(1_000_000_000n);
  });
});
