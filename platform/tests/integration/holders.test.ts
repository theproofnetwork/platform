import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { accounts, ledgerEntries, markets, orders, outcomes } from '@/db/schema';
import { prices } from '@/lib/lmsr';
import { coarseNearestMicro } from '@/lib/stake';
import { resolve, trade, voidMarket } from '@/server/engine';
import { marketHolders } from '@/server/holders';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

/**
 * Issue #217: who holds a market, and after it resolves what each account made in it.
 *
 * Every account's exact positions are public already (`GET /accounts/{handle}/positions`, #47, #262), so the list
 * shows exact shares; the profit is rounded to two significant figures, as the ranking's `realised`, and the tape
 * stays anonymous. The engine's LMSR makes profit the account's contribution to the winning price, and the profits of
 * all accounts add up to what the market maker lost.
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(async () => {
  await closePool();
});

const MAX = 10n ** 15n;
const UNIT = 1_000_000;
const micro = (units: number) => BigInt(Math.round(units * UNIT));

type Market = Awaited<ReturnType<typeof makeMarket>>;

async function buy(accountId: string, market: Market, side: 'yes' | 'no', shares: bigint) {
  return trade(accountId, market.marketId, side === 'yes' ? market.yes : market.no, shares, MAX, null, db);
}

/** A reproducible stream of numbers in [0, 1). */
function stream(seed: number) {
  let s = seed;
  return () => (s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296;
}

/**
 * `n` random orders by these accounts on both sides, buys and sales (a sale is part of what is held on that side), as a
 * seeded market has them: accounts that sell out, that buy both sides (the pairs close at once, #218), and some that end
 * up with nothing.
 */
async function crowd(market: Market, traders: { id: string }[], n: number, seed: number) {
  const next = stream(seed);
  const held = new Map<string, bigint>();
  for (let i = 0; i < n; i++) {
    const who = traders[Math.floor(next() * traders.length)].id;
    const side = next() < 0.5 ? 'yes' : 'no';
    const key = `${who}:${side}`;
    const have = held.get(key) ?? 0n;
    const sell = have > micro(1) && next() < 0.4;
    const shares = sell ? -(have * BigInt(1 + Math.floor(next() * 4))) / 4n : micro(1 + next() * 40);
    const fill = await buy(who, market, side, shares);
    held.set(key, fill.positionAfterMicro);
    // Buying the other side of a position closes the pairs on the same order (#218): the other side holds that much less.
    const otherKey = `${who}:${side === 'yes' ? 'no' : 'yes'}`;
    held.set(otherKey, (held.get(otherKey) ?? 0n) - fill.redeemedPairsMicro);
  }
}

async function board(marketId: string) {
  const [market] = await db.select().from(markets).where(eq(markets.id, marketId));
  const rows = await db.select().from(outcomes).where(eq(outcomes.marketId, marketId)).orderBy(asc(outcomes.ordinal));
  return { market, rows };
}

/** What the account's ledger shows it made in the market: what its orders cost, the pairs it closed and its settlement, in the ledger's words. */
async function ledgerProfit(accountId: string, marketId: string): Promise<bigint> {
  const [row] = await db
    .select({ sum: sql<string>`coalesce(sum(${ledgerEntries.deltaMicro}), 0)` })
    .from(ledgerEntries)
    .where(
      and(
        eq(ledgerEntries.accountId, accountId),
        eq(ledgerEntries.marketId, marketId),
        inArray(ledgerEntries.reason, ['trade', 'settlement', 'redeem']),
      ),
    );
  return BigInt(row.sum);
}

describe('who holds a market while it trades', () => {
  it('F-217-AC1: lists each account with its exact shares on each side, the most first, and no profit yet', async () => {
    const alice = await personWithToken('alice');
    const market = await makeMarket(alice.account.id, 'twin', 'Twin primes');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    const dave = await personWithToken('dave');
    const erin = await personWithToken('erin');

    await buy(bob.account.id, market, 'yes', 12_345_678n);
    await buy(bob.account.id, market, 'yes', -2_345_678n);
    await buy(carol.account.id, market, 'no', 25_000_000n);
    // Both sides: the second order closes the 2 pairs (#218), so what is left is 1.5 of YES.
    await buy(dave.account.id, market, 'no', 2_000_000n);
    await buy(dave.account.id, market, 'yes', 3_500_000n);
    // Bought and sold: holds nothing, so is not a holder.
    await buy(erin.account.id, market, 'yes', 4_000_000n);
    await buy(erin.account.id, market, 'yes', -4_000_000n);

    const res = await api('GET', `/markets/${market.marketId}/holders`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'open', resolvedOutcome: null, total: 3 });
    expect(
      res.body.items.map((i: { handle: string; positions: unknown[]; profitMicro: unknown }) => [
        i.handle,
        i.positions,
        i.profitMicro,
      ]),
    ).toEqual([
      ['carol', [{ outcome: 'no', sharesMicro: '25000000' }], null],
      ['bob', [{ outcome: 'yes', sharesMicro: '10000000' }], null],
      ['dave', [{ outcome: 'yes', sharesMicro: '1500000' }], null],
    ]);
    expect(res.body.items[0]).toMatchObject({
      displayName: 'carol',
      isBot: false,
      official: false,
      url: 'http://test.local/u/carol',
    });

    // The same exact shares as the trader's own profile gives.
    const profile = await api('GET', '/accounts/bob/positions');
    expect(profile.body.open[0].positions[0]).toMatchObject({ outcome: 'yes', sharesMicro: '10000000' });
  });

  it('F-217-AC2: the tape stays anonymous: no order, time, cost, balance or address comes with it', async () => {
    const alice = await personWithToken('alice');
    const market = await makeMarket(alice.account.id);
    const bob = await personWithToken('bob');
    await buy(bob.account.id, market, 'yes', 5_000_000n);

    const res = await api('GET', `/markets/${market.marketId}/holders`);
    expect(Object.keys(res.body.items[0]).sort()).toEqual([
      'displayName',
      'handle',
      'isBot',
      'official',
      'positions',
      'profitMicro',
      'url',
    ]);
    const text = JSON.stringify(res.body);
    for (const key of ['costMicro', 'balanceMicro', 'createdAt', 'priceAfter', 'orderId', 'email', 'agent"']) {
      expect(text).not.toContain(key);
    }
  });

  it('F-217-AC3: an agent’s account is listed as it is on the ranking, marked; limit cuts the list, total says how long it was', async () => {
    const alice = await personWithToken('alice');
    const market = await makeMarket(alice.account.id);
    const bot = await personWithToken('helper-bot');
    await db.update(accounts).set({ isBot: true }).where(eq(accounts.id, bot.account.id));
    const bob = await personWithToken('bob');
    await buy(bob.account.id, market, 'yes', 5_000_000n);
    await buy(bot.account.id, market, 'no', 9_000_000n);

    const res = await api('GET', `/markets/${market.marketId}/holders?limit=1`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ handle: 'helper-bot', isBot: true });
    expect((await api('GET', `/markets/${market.marketId}/holders?limit=0`)).status).toBe(400);
  });

  it('F-217-AC4: a market nobody traded in, and a market that is not there', async () => {
    const alice = await personWithToken('alice');
    const market = await makeMarket(alice.account.id);
    // The creator opened it and holds no shares.
    expect((await api('GET', `/markets/${market.marketId}/holders`)).body).toEqual({
      status: 'open',
      resolvedOutcome: null,
      total: 0,
      items: [],
    });
    expect((await api('GET', '/markets/00000000-0000-4000-8000-000000000000/holders')).status).toBe(404);
  });

  it('F-217-AC5: a voided market lists nobody: every order was reversed', async () => {
    const alice = await personWithToken('alice');
    const market = await makeMarket(alice.account.id);
    const bob = await personWithToken('bob');
    await buy(bob.account.id, market, 'yes', 5_000_000n);
    const admin = await makeTrader('admin-one');
    await voidMarket(market.marketId, admin.id, 'for the test', db);

    const res = await api('GET', `/markets/${market.marketId}/holders`);
    expect(res.body).toEqual({ status: 'voided', resolvedOutcome: null, total: 0, items: [] });
  });
});

describe('what each holder made once it is resolved', () => {
  async function resolvedMarket(verdict: 'yes' | 'no', seed: number) {
    const creator = await makeTrader(`creator-${seed}`);
    const market = await makeMarket(creator.id, `market-${seed}`);
    const traders = await Promise.all(['ann', 'ben', 'cat', 'dan', 'eve'].map((h) => makeTrader(`${h}-${seed}`)));
    await crowd(market, traders, 40, seed);
    expect(await resolve(market.marketId, verdict, null, db)).toBe(true);
    return { creator, market, traders };
  }

  for (const [verdict, seed] of [
    ['yes', 7],
    ['no', 11],
  ] as const) {
    it(`F-217-AC6: the profits of all accounts add up to what the market maker lost, b·ln(2·p_final), resolved ${verdict.toUpperCase()}`, async () => {
      const { creator, market } = await resolvedMarket(verdict, seed);
      const held = await marketHolders(market.marketId, db);
      expect(held).toMatchObject({ status: 'resolved', resolvedOutcome: verdict });
      const total = held!.holders.reduce((s, h) => s + h.profitMicro!, 0n);

      // In integers, exactly: the maker holds the collateral plus what every order cost minus what the winning shares
      // were paid, and gives the rest back to the creator.
      const { market: row, rows } = await board(market.marketId);
      // The creator traded nothing, so its settlement is the maker's rest, the collateral less what was lost.
      const returned = await ledgerProfit(creator.id, market.marketId);
      expect(total).toBe(row.collateralMicro - returned);

      // In real numbers, up to the rounding of each order's cost: `costToMicro` rounds every order up, in the maker's
      // favour, so the sum is a little under the bound, by less than a micro-unit per order.
      const win = rows.findIndex((r) => r.label === verdict);
      const pFinal = prices(
        rows.map((r) => Number(r.sharesMicro)),
        row.b,
      )[win];
      const bound = row.b * Math.log(2 * pFinal);
      const [{ n }] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(orders)
        .where(eq(orders.marketId, market.marketId));
      expect(n).toBe(40);
      expect(Number(total)).toBeLessThanOrEqual(bound + 1e-3);
      expect(Number(total)).toBeGreaterThan(bound - n - 1e-3);
      // The maker loses at most b·ln 2, its collateral, whatever happened.
      expect(total).toBeLessThanOrEqual(row.collateralMicro);
    });
  }

  it('F-217-AC7: an account’s profit is what its ledger shows it made in the market, and what its orders added to the winning outcome’s price, b·(ln p′ − ln p)', async () => {
    const { market } = await resolvedMarket('yes', 5);
    const { market: row, rows } = await board(market.marketId);
    const win = rows.findIndex((r) => r.label === 'yes');
    const held = await marketHolders(market.marketId, db);
    expect(held!.holders.length).toBeGreaterThan(1);
    for (const holder of held!.holders) {
      expect(holder.profitMicro, holder.handle).toBe(await ledgerProfit(holder.accountId, market.marketId));
      const mine = await db
        .select()
        .from(orders)
        .where(and(eq(orders.marketId, market.marketId), eq(orders.accountId, holder.accountId)))
        .orderBy(asc(orders.createdAt), asc(orders.id));
      // The winning outcome's price before and after each order, from the order's own outcome (two outcomes).
      const winning = (o: (typeof mine)[number], price: number) => (o.outcomeId === rows[win].id ? price : 1 - price);
      const contribution = mine.reduce(
        (s, o) => s + row.b * (Math.log(winning(o, o.priceAfter)) - Math.log(winning(o, o.priceBefore))),
        0,
      );
      // Each order's cost is rounded up to a micro-unit, so the profit is lower by less than one per order.
      expect(Number(holder.profitMicro), holder.handle).toBeLessThanOrEqual(contribution + 1e-3);
      expect(Number(holder.profitMicro), holder.handle).toBeGreaterThan(contribution - mine.length - 1e-3);
    }
  });

  it('F-217-AC8: the list gives what each held when it resolved and its profit to two figures, the most first; one that sold out is there too', async () => {
    const alice = await personWithToken('alice');
    const market = await makeMarket(alice.account.id, 'goldbach', 'Goldbach');
    const bob = await personWithToken('bob');
    const carol = await personWithToken('carol');
    const dave = await personWithToken('dave');
    const erin = await personWithToken('erin');

    // Bob moves the price up first, then carol and dave follow it, erin is early and sells out near the top.
    await buy(bob.account.id, market, 'yes', micro(30));
    await buy(erin.account.id, market, 'yes', micro(10));
    await buy(carol.account.id, market, 'yes', micro(20));
    await buy(erin.account.id, market, 'yes', -micro(10));
    await buy(dave.account.id, market, 'no', micro(15));
    await buy(dave.account.id, market, 'yes', micro(5));
    await resolve(market.marketId, 'yes', null, db);

    const exact = (await marketHolders(market.marketId, db))!.holders;
    const res = await api('GET', `/markets/${market.marketId}/holders`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'resolved', resolvedOutcome: 'yes', total: 4 });
    const items = res.body.items as {
      handle: string;
      positions: { outcome: string; sharesMicro: string }[];
      profitMicro: string;
    }[];
    // The most profit first, and it is the exact profit's order.
    expect(items.map((i) => i.handle)).toEqual(exact.map((h) => h.handle));
    expect(items[0].handle).toBe('bob');
    for (const item of items) {
      const holder = exact.find((h) => h.handle === item.handle)!;
      // Two significant figures of the exact profit, as the ranking's `realised`; never the exact one.
      expect(item.profitMicro).toBe(coarseNearestMicro(holder.profitMicro!).toString());
      expect(item.profitMicro.replace(/^-/, '').replace(/0+$/, '').length).toBeLessThanOrEqual(2);
    }
    // What each held when it resolved: the engine zeroed `positions`, the orders say.
    expect(Object.fromEntries(items.map((i) => [i.handle, i.positions]))).toEqual({
      bob: [{ outcome: 'yes', sharesMicro: '30000000' }],
      carol: [{ outcome: 'yes', sharesMicro: '20000000' }],
      // Dave bought 15 NO and then 5 YES: 5 pairs closed (#218), so 10 NO were left.
      dave: [{ outcome: 'no', sharesMicro: '10000000' }],
      erin: [],
    });
    // Dave bought NO against the price and lost it; erin sold out above where she bought, and kept a gain.
    expect(BigInt(items.find((i) => i.handle === 'dave')!.profitMicro)).toBeLessThan(0n);
    expect(items.map((i) => i.handle).indexOf('erin')).toBeLessThan(items.map((i) => i.handle).indexOf('dave'));
  });

  it('F-217-AC9: for an account that traded in one market, its profit there is its realised profit on the ranking', async () => {
    const { traders, market } = await resolvedMarket('no', 3);
    const exact = (await marketHolders(market.marketId, db))!.holders;
    const ranked = await api('GET', '/ranking?sort=realised&limit=500');
    expect(ranked.status).toBe(200);
    let seen = 0;
    for (const t of traders) {
      const mine = exact.find((h) => h.accountId === t.id);
      const [account] = await db.select().from(accounts).where(eq(accounts.id, t.id));
      const row = ranked.body.items.find((r: { handle: string }) => r.handle === account.handle);
      if (!mine) {
        expect(row.realisedMicro).toBeNull();
        continue;
      }
      seen++;
      expect(row.realisedMicro, account.handle).toBe(coarseNearestMicro(mine.profitMicro!).toString());
    }
    expect(seen).toBeGreaterThan(1);
  });
});
