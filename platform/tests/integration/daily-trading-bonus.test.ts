import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, events, ledgerEntries, markets, orders, settings, tradingDays } from '@/db/schema';
import { coarseStakeMicro } from '@/lib/stake';
import { addDays, utcDay } from '@/lib/trading-days';
import { trade } from '@/server/engine';
import { placeLimitOrder } from '@/server/limit-orders';
import { checkMoney } from '@/server/money-check';
import {
  DAILY_TRADING_BONUS_MICRO_KEY,
  DAILY_TRADING_BONUS_MIN_FILL_BPS_KEY,
  getDailyTradingBonus,
} from '@/server/settings';
import { recordTradingDays, streakOf } from '@/server/trading-days';
import { api, personWithToken } from './api-client';
import {
  balanceOf,
  clearSettings,
  closePool,
  db,
  makeMarket,
  makeTrader,
  resetDatabase,
  totalBalance,
} from './helpers';

/**
 * Issue #223: the daily trading bonus. An account's first qualifying fill of a UTC day pays it a `grant`, once a day
 * (the key of `trading_days`), market orders and limit orders alike, resting orders filled by someone else too; never a
 * house account. The two settings are read, validated and logged like the others (#408). The tests pin the bonus to 0
 * (`helpers.ts`), so each test here sets the one it needs.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const M = 1_000_000n;
const MAX = 10n ** 15n;
const BONUS = 50n * M;

async function setBonus(bonusMicro: bigint, minFillBps?: number) {
  const rows: { key: string; value: number }[] = [{ key: DAILY_TRADING_BONUS_MICRO_KEY, value: Number(bonusMicro) }];
  if (minFillBps !== undefined) rows.push({ key: DAILY_TRADING_BONUS_MIN_FILL_BPS_KEY, value: minFillBps });
  await db
    .insert(settings)
    .values(rows)
    .onConflictDoUpdate({ target: settings.key, set: { value: sql`excluded.value` } });
}

type Market = Awaited<ReturnType<typeof makeMarket>>;
const buy = (accountId: string, m: Market, shares: bigint, side: 'yes' | 'no' = 'yes') =>
  trade(accountId, m.marketId, side === 'yes' ? m.yes : m.no, shares, MAX, null, db);

/** The bonus grants an account got: `grant` rows that name a fill. */
const bonusRows = (accountId: string) =>
  db
    .select()
    .from(ledgerEntries)
    .where(
      and(eq(ledgerEntries.accountId, accountId), eq(ledgerEntries.reason, 'grant'), isNotNull(ledgerEntries.orderId)),
    );
const daysOf = (accountId: string) => db.select().from(tradingDays).where(eq(tradingDays.accountId, accountId));
const sound = async () => expect((await checkMoney(db)).problems).toEqual([]);

/** Moves an account's trading day of today to `n` days ago, as if its fill had been then. */
async function moveToday(accountId: string, n: number) {
  const today = utcDay(new Date());
  await db
    .update(tradingDays)
    .set({ day: addDays(today, -n) })
    .where(and(eq(tradingDays.accountId, accountId), eq(tradingDays.day, today)));
}

describe('the daily trading bonus (issue #223)', () => {
  it('F-223-once-a-day: the first qualifying fill of a UTC day pays the bonus as a grant, the second pays nothing; the next day pays again', async () => {
    await setBonus(BONUS);
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'bonus-once');
    const trader = await makeTrader('trader');
    const start = await balanceOf(trader.id);

    const first = await buy(trader.id, m, 40n * M);
    expect(first.costMicro).toBeGreaterThanOrEqual(12_500_000n);
    // The fill's balance after is the account's balance, the bonus included.
    expect(first.balanceAfterMicro).toBe(start - first.costMicro + BONUS);
    expect(await balanceOf(trader.id)).toBe(start - first.costMicro + BONUS);
    const [row] = await bonusRows(trader.id);
    expect(row).toMatchObject({ deltaMicro: BONUS, orderId: first.orderId, marketId: null });
    expect(await daysOf(trader.id)).toMatchObject([
      { day: utcDay(new Date()), orderId: first.orderId, bonusMicro: BONUS },
    ]);

    const second = await buy(trader.id, m, 40n * M);
    expect(second.balanceAfterMicro).toBe(start - first.costMicro - second.costMicro + BONUS);
    expect(await bonusRows(trader.id)).toHaveLength(1);
    expect(await daysOf(trader.id)).toHaveLength(1);

    // As if the first fill had been yesterday: today has no trading day yet, and the next fill pays again.
    await moveToday(trader.id, 1);
    expect(await streakOf(trader.id, db)).toMatchObject({ current: 1, longest: 1 });
    const third = await buy(trader.id, m, -40n * M);
    expect(await bonusRows(trader.id)).toHaveLength(2);
    expect(await balanceOf(trader.id)).toBe(start - first.costMicro - second.costMicro - third.costMicro + 2n * BONUS);
    expect(await streakOf(trader.id, db)).toMatchObject({ current: 2, longest: 2, lastDay: utcDay(new Date()) });

    // Money: the bonuses are sources, so the balances still add up to the grants.
    const report = await checkMoney(db);
    expect(report.problems).toEqual([]);
    expect(report.bonusesMicro).toBe(2n * BONUS);
    expect(report.storesMicro).toBe(report.sourcesMicro);
  });

  it('F-223-minimum: a fill below the minimum earns nothing and makes no trading day; a later one above it does', async () => {
    await setBonus(BONUS);
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'bonus-minimum');
    const trader = await makeTrader('trader');
    const small = await buy(trader.id, m, 2n * M);
    expect(small.costMicro).toBeLessThan(12_500_000n);
    expect(await bonusRows(trader.id)).toEqual([]);
    expect(await daysOf(trader.id)).toEqual([]);
    expect(await streakOf(trader.id, db)).toEqual({ current: 0, longest: 0, lastDay: null });

    // A higher minimum: the whole bonus. 40 shares cost about 20, not 50: still nothing.
    await setBonus(BONUS, 10_000);
    await buy(trader.id, m, 40n * M);
    expect(await bonusRows(trader.id)).toEqual([]);
    // No minimum at all: any fill that costs something qualifies.
    await setBonus(BONUS, 0);
    const tiny = await buy(trader.id, m, 2n * M);
    expect(await bonusRows(trader.id)).toMatchObject([{ orderId: tiny.orderId, deltaMicro: BONUS }]);
    await sound();
  });

  it('F-223-off: a bonus of 0 pays nothing and writes no ledger row; the day still counts for the streak', async () => {
    await setBonus(0n);
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'bonus-off');
    const trader = await makeTrader('trader');
    const start = await balanceOf(trader.id);
    const fill = await buy(trader.id, m, 40n * M);
    expect(await balanceOf(trader.id)).toBe(start - fill.costMicro);
    expect(await bonusRows(trader.id)).toEqual([]);
    expect(await daysOf(trader.id)).toMatchObject([{ orderId: fill.orderId, bonusMicro: 0n }]);
    expect(await streakOf(trader.id, db)).toMatchObject({ current: 1, longest: 1 });
    expect((await checkMoney(db)).bonusesMicro).toBe(0n);
    await sound();
  });

  it('F-223-concurrent: fills started together, on two markets and on one, pay the bonus once', async () => {
    await setBonus(BONUS);
    const creator = await makeTrader('creator', 10_000n * M);
    const a = await makeMarket(creator.id, 'bonus-race-a');
    const b = await makeMarket(creator.id, 'bonus-race-b');
    const trader = await makeTrader('trader', 5_000n * M);
    const start = await balanceOf(trader.id);
    const fills = await Promise.all([
      buy(trader.id, a, 40n * M),
      buy(trader.id, b, 40n * M),
      buy(trader.id, a, 40n * M, 'no'),
      buy(trader.id, b, 40n * M, 'no'),
    ]);
    expect(await bonusRows(trader.id)).toHaveLength(1);
    expect(await daysOf(trader.id)).toHaveLength(1);
    const spent = fills.reduce((sum, f) => sum + f.costMicro, 0n);
    // Each pair of YES and NO is redeemed at 1 a pair in the order that makes it (#218).
    const redeemed = fills.reduce((sum, f) => sum + f.redeemPayoutMicro, 0n);
    expect(await balanceOf(trader.id)).toBe(start - spent + redeemed + BONUS);
    await sound();
  });

  it('F-223-limit-orders: a limit order’s crossing fill and a resting order filled by someone else both earn it; the market maker never does', async () => {
    await setBonus(BONUS);
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'bonus-book', 'bonus-book', 'book');
    const seller = await makeTrader('seller');
    const shorter = await makeTrader('shorter');
    const resting = await makeTrader('resting');
    const crossing = await makeTrader('crossing');
    // The seller's market order: its first fill today. The shorter's brings the maker back to 50%, so that a buy at 50%
    // is inside its spread (levels at 50.5% and 49.5%).
    const bought = await buy(seller.id, m, 40n * M);
    expect(await bonusRows(seller.id)).toMatchObject([{ orderId: bought.orderId }]);
    await buy(shorter.id, m, 40n * M, 'no');

    // A buy at 50% rests inside the maker's spread: no fill, no day.
    const placed = await placeLimitOrder(
      {
        accountId: resting.id,
        marketId: m.marketId,
        outcome: 'yes',
        side: 'buy',
        sharesMicro: 40n * M,
        limitLevel: 50,
        idempotencyKey: null,
        via: null,
      },
      db,
    );
    expect(placed.fill).toBeNull();
    expect(await daysOf(resting.id)).toEqual([]);

    // The seller's sale meets it: the resting order's owner earns the bonus on its own fill (20 of cash).
    const sold = await buy(seller.id, m, -40n * M);
    const [restingRow] = await db
      .select()
      .from(orders)
      .where(and(eq(orders.accountId, resting.id), isNotNull(orders.restingOrderId)));
    expect(restingRow.costMicro).toBe(20n * M);
    expect(await bonusRows(resting.id)).toMatchObject([{ orderId: restingRow.id, deltaMicro: BONUS }]);
    // The seller had its day already.
    expect(sold.costMicro).toBeLessThan(0n);
    expect(await bonusRows(seller.id)).toHaveLength(1);

    // A limit order that crosses at once: its fill counts like a market order's.
    const crossed = await placeLimitOrder(
      {
        accountId: crossing.id,
        marketId: m.marketId,
        outcome: 'yes',
        side: 'buy',
        sharesMicro: 40n * M,
        limitLevel: 99,
        idempotencyKey: null,
        via: null,
      },
      db,
    );
    expect(crossed.fill).not.toBeNull();
    expect(await bonusRows(crossing.id)).toMatchObject([{ orderId: crossed.fill!.orderId, deltaMicro: BONUS }]);

    // The market's maker, a house account, has no day and no grant; nor has any house account.
    const [{ makerAccountId }] = await db.select().from(markets).where(eq(markets.id, m.marketId));
    expect(await daysOf(makerAccountId)).toEqual([]);
    const houseDays = await db
      .select()
      .from(tradingDays)
      .innerJoin(accounts, eq(accounts.id, tradingDays.accountId))
      .where(eq(accounts.isHouse, true));
    expect(houseDays).toEqual([]);
    await sound();
  });

  it('F-223-no-maker: house, platform and admin accounts are never paid, even when handed a fill', async () => {
    await setBonus(BONUS);
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'bonus-house');
    const [order] = await db.select().from(orders).limit(1);
    const someOrder = order?.id ?? (await buy(creator.id, m, 40n * M)).orderId;
    const [{ makerAccountId }] = await db.select().from(markets).where(eq(markets.id, m.marketId));
    const [maker] = await db.select().from(accounts).where(eq(accounts.id, makerAccountId));
    const platform = { ...maker, id: creator.id, isHouse: false, isPlatform: true };
    const admin = { ...maker, id: creator.id, isHouse: false, isAdmin: true };
    const paid = await db.transaction((tx) =>
      recordTradingDays(tx, [
        { account: maker, orderId: someOrder, cashMicro: 40n * M, at: new Date() },
        { account: platform, orderId: someOrder, cashMicro: 40n * M, at: new Date() },
        { account: admin, orderId: someOrder, cashMicro: 40n * M, at: new Date() },
      ]),
    );
    expect(paid.size).toBe(0);
    expect(await daysOf(makerAccountId)).toEqual([]);
    await sound();
  });

  it('F-223-profile: the profile carries the streak, and the activity endpoint the volume per UTC day, coarsened', async () => {
    await setBonus(BONUS);
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'bonus-profile');
    const trader = await makeTrader('streaker');
    const a = await buy(trader.id, m, 40n * M);
    const b = await buy(trader.id, m, 2n * M);
    // Two more days in a row before today, and an older run of three.
    const today = utcDay(new Date());
    await db
      .insert(tradingDays)
      .values([1, 2, 10, 11, 12].map((n) => ({ accountId: trader.id, day: addDays(today, -n) })));
    const profile = await api('GET', `/accounts/${trader.handle}`);
    expect(profile.status).toBe(200);
    expect(profile.body.tradingStreak).toEqual({ current: 3, longest: 3, lastDay: today });

    const activity = await api('GET', `/accounts/${trader.handle}/activity`);
    expect(activity.status).toBe(200);
    // Volume as the ranking counts it, the cash of its orders by size, to two significant figures: never a count.
    const volume = coarseStakeMicro(a.costMicro + b.costMicro);
    expect(activity.body).toEqual({
      from: addDays(today, -364),
      to: today,
      days: [{ date: today, volumeMicro: volume.toString() }],
    });
    expect(volume.toString()).toMatch(/^\d{2}0+$/);
    expect((await api('GET', '/accounts/nobody-here/activity')).status).toBe(404);
  });

  it('F-223-fill-answer: an order’s answer says the bonus it earned and the streak; then null, and null below the minimum', async () => {
    await setBonus(BONUS);
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'bonus-answer');
    const small = await personWithToken('small');
    const order = (token: string, sharesMicro: bigint, idempotencyKey?: string) =>
      api('POST', `/markets/${m.marketId}/orders`, {
        token,
        body: { outcome: 'yes', sharesMicro: sharesMicro.toString(), maxCostMicro: MAX.toString(), idempotencyKey },
      });
    // Below the minimum: no bonus, and the day is still open.
    const tiny = await order(small.token, 2n * M);
    expect(tiny.status).toBe(201);
    expect(tiny.body.dailyBonus).toBeNull();

    const trader = await personWithToken('answered');
    // Yesterday was a trading day: today's fill makes a streak of 2.
    await db.insert(tradingDays).values({ accountId: trader.account.id, day: addDays(utcDay(new Date()), -1) });
    const first = await order(trader.token, 40n * M, 'bonus-key-1');
    expect(first.status).toBe(201);
    expect(first.body.dailyBonus).toEqual({ paidMicro: BONUS.toString(), streak: 2 });
    // A retry with the key answers the same fill, the bonus with it, and pays nothing more.
    const replay = await order(trader.token, 40n * M, 'bonus-key-1');
    expect(replay.status).toBe(200);
    expect(replay.body.dailyBonus).toEqual({ paidMicro: BONUS.toString(), streak: 2 });
    const second = await order(trader.token, 40n * M);
    expect(second.body.dailyBonus).toBeNull();
    expect(await bonusRows(trader.account.id)).toHaveLength(1);

    // /me/orders marks the fill that earned it, and no other.
    const mine = await api('GET', '/me/orders', { token: trader.token });
    const marked = mine.body.items.map((o: { id: string; dailyBonusMicro: string | null }) => [
      o.id,
      o.dailyBonusMicro,
    ]);
    expect(marked).toEqual([
      [second.body.orderId, null],
      [first.body.orderId, BONUS.toString()],
    ]);
    await sound();
  });

  it('F-223-limit-answer: a limit order that crosses on placement says the bonus in its fill', async () => {
    await setBonus(BONUS);
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'bonus-limit-answer', 'bonus-limit-answer', 'book');
    const trader = await personWithToken('crosser');
    const placed = await api('POST', `/markets/${m.marketId}/limit-orders`, {
      token: trader.token,
      body: { outcome: 'yes', side: 'buy', sharesMicro: (40n * M).toString(), limitLevel: 99 },
    });
    expect(placed.status).toBe(201);
    expect(placed.body.fill.dailyBonus).toEqual({ paidMicro: BONUS.toString(), streak: 1 });
  });

  it('F-223-me: GET /me says the bonus, the least fill and whether today’s is earned; null when off or for an admin', async () => {
    await setBonus(BONUS);
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'bonus-me');
    const trader = await personWithToken('me-trader');
    const me = async (token: string) => (await api('GET', '/me', { token })).body.dailyBonus;
    expect(await me(trader.token)).toEqual({
      amountMicro: BONUS.toString(),
      minFillMicro: '12500000',
      earnedToday: false,
      streak: { current: 0, longest: 0 },
    });
    await buy(trader.account.id, m, 40n * M);
    expect(await me(trader.token)).toEqual({
      amountMicro: BONUS.toString(),
      minFillMicro: '12500000',
      earnedToday: true,
      streak: { current: 1, longest: 1 },
    });
    // The amounts are the settings', not written anywhere else.
    await setBonus(20n * M, 5000);
    expect(await me(trader.token)).toMatchObject({ amountMicro: '20000000', minFillMicro: '10000000' });
    // An admin can't get it, and nobody can while it is off.
    const root = await personWithToken('root-me', ['read', 'trade', 'admin']);
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, root.account.id));
    expect(await me(root.token)).toBeNull();
    await setBonus(0n);
    expect(await me(trader.token)).toBeNull();
  });
});

describe('the daily trading bonus settings (issue #223)', () => {
  const admin = () => personWithToken('root', ['read', 'trade', 'admin']);
  const patch = (token: string, body: unknown) => api('PATCH', '/admin/settings', { token, body });

  it('F-223-settings-defaults: unset, the bonus is 50 and the minimum a quarter of it', async () => {
    await clearSettings();
    expect(await getDailyTradingBonus(db)).toEqual({ bonusMicro: BONUS, minFillBps: 2500 });
    const root = await admin();
    const res = await api('GET', '/admin/settings', { token: root.token });
    expect(res.body).toMatchObject({
      dailyTradingBonusMicro: '50000000',
      dailyTradingBonusMinFillBps: 2500,
      allowed: {
        dailyTradingBonusMicro: { min: '0', max: '1000000000' },
        dailyTradingBonusMinFillBps: { min: 0, max: 10000 },
      },
    });
  });

  it('F-223-settings-validation: in range and whole, or a 400 that changes nothing; a change is read back and logged', async () => {
    await clearSettings();
    const root = await admin();
    for (const bad of [-1, 1_000_000_001, 1.5, 'fifty', '-5', null, true, {}]) {
      const res = await patch(root.token, { dailyTradingBonusMicro: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    }
    for (const bad of [-1, 10_001, 0.5, '2500', null, false]) {
      const res = await patch(root.token, { dailyTradingBonusMinFillBps: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    // All or none: a valid bonus beside an invalid minimum sets neither.
    expect(
      (await patch(root.token, { dailyTradingBonusMicro: '10000000', dailyTradingBonusMinFillBps: -1 })).status,
    ).toBe(400);
    expect(await db.select().from(settings)).toEqual([]);

    const ok = await patch(root.token, { dailyTradingBonusMicro: '10000000', dailyTradingBonusMinFillBps: 5000 });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ dailyTradingBonusMicro: '10000000', dailyTradingBonusMinFillBps: 5000 });
    expect(await getDailyTradingBonus(db)).toEqual({ bonusMicro: 10n * M, minFillBps: 5000 });
    // A JSON integer works too, and 0 turns it off.
    expect((await patch(root.token, { dailyTradingBonusMicro: 0 })).body.dailyTradingBonusMicro).toBe('0');
    // The log is written in the background, after the commit: one row for each change that went through.
    const logged = async () =>
      (
        await db
          .select()
          .from(events)
          .where(and(eq(events.kind, 'settings.changed'), eq(events.accountId, root.account.id)))
      ).length;
    for (let i = 0; i < 100 && (await logged()) < 2; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(await logged()).toBe(2);
    // A trader can't.
    const trader = await personWithToken('alice');
    expect((await patch(trader.token, { dailyTradingBonusMicro: 0 })).status).toBe(403);
  });

  it('F-223-conservation: with the bonus on, the balances still add up to everything granted', async () => {
    await setBonus(BONUS);
    const creator = await makeTrader('creator', 5_000n * M);
    const m = await makeMarket(creator.id, 'bonus-conservation');
    const traders = await Promise.all(['t0', 't1', 't2'].map((h) => makeTrader(h)));
    for (const t of traders) await buy(t.id, m, 40n * M);
    const grants = await db
      .select({ total: sql<string>`coalesce(sum(${ledgerEntries.deltaMicro}), 0)` })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.reason, 'grant'));
    expect(await totalBalance()).toBe(BigInt(grants[0].total));
    await sound();
  });
});
