import { asc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markets, orders, outcomes } from '@/db/schema';
import { CHANGE_WINDOW_MS } from '@/lib/cards';
import { referencePrice, type RealLevel } from '@/lib/reference-price';
import { trade } from '@/server/engine';
import { cardsFor, problemForecast } from '@/server/cards';
import { getMaker } from '@/server/makers';
import { checkMoney } from '@/server/money-check';
import { currentReference, setDepthSource, tradeYes } from '@/server/reference';
import { marketsOfProblems, priceHistories, pricesAt } from '@/server/views';
import { api } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * Issue #219, step 9 of `specs/market-maker.md`: the reference price, stored with every fill and read by the cards, the
 * sparklines, the forecast and the API. The rule is `tests/unit/reference-price.test.ts`. Here: that for a market with
 * no resting order (the LMSR, and a book until limit orders exist) nothing any page reads has changed, and that with
 * resting depth (a fake `depthByLevel`: the limit orders are another branch) the same reads give the reference price.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);
afterEach(() => setDepthSource(null));

const MAX = 10n ** 15n;
const M = 1_000_000n;

type Market = Awaited<ReturnType<typeof makeMarket>>;
const buy = (accountId: string, m: Market, side: 'yes' | 'no', shares: bigint) =>
  trade(accountId, m.marketId, side === 'yes' ? m.yes : m.no, shares, MAX, null, db);
const sell = (accountId: string, m: Market, side: 'yes' | 'no', shares: bigint) =>
  trade(accountId, m.marketId, side === 'yes' ? m.yes : m.no, -shares, MAX, null, db);

const marketRow = async (id: string) => (await db.select().from(markets).where(eq(markets.id, id)))[0];
const fillsOf = async (id: string) =>
  db
    .select({ order: orders, label: outcomes.label })
    .from(orders)
    .innerJoin(outcomes, eq(outcomes.id, orders.outcomeId))
    .where(eq(orders.marketId, id))
    .orderBy(asc(orders.createdAt), asc(orders.id));
/** The YES price a fill left, as every page read it before the reference price existed. */
const oldYesAfter = (f: { order: typeof orders.$inferSelect; label: string }) =>
  f.label === 'yes' ? f.order.priceAfter : 1 - f.order.priceAfter;

/** A market of `maker` and the trades that move its price both ways. */
async function traded(maker: 'lmsr' | 'book', slug: string) {
  const creator = await makeTrader(`creator-${slug}`);
  const alice = await makeTrader(`alice-${slug}`);
  const bob = await makeTrader(`bob-${slug}`);
  const m = await makeMarket(creator.id, slug, slug, maker);
  await buy(alice.id, m, 'yes', 20n * M);
  await buy(bob.id, m, 'no', 45n * M);
  await sell(alice.id, m, 'yes', 5n * M);
  return { m, alice, bob, creator };
}

/** What the maker's own price is now, from the stored shares. */
async function curveOf(m: Market): Promise<number> {
  const row = await marketRow(m.marketId);
  const board = await db
    .select()
    .from(outcomes)
    .where(eq(outcomes.marketId, m.marketId))
    .orderBy(asc(outcomes.ordinal));
  const maker = getMaker(row.maker);
  return maker.yesPrice(
    maker.stateOf(
      row.b,
      board.map((o) => o.sharesMicro),
      row.makerParams,
    ),
  );
}

describe('F-219-refprice-nochange: with no resting order, every read of the market’s price is what it was', () => {
  for (const maker of ['lmsr', 'book'] as const) {
    it(`${maker}: the market, the fills, the history, the cards, the forecast and the tape`, async () => {
      const { m } = await traded(maker, `nochange-${maker}`);
      const curve = await curveOf(m);
      const row = await marketRow(m.marketId);
      const fills = await fillsOf(m.marketId);

      // Stored: the sort price is the curve's, and every fill's reference is the YES price it left.
      expect(row.headline).toBe(curve);
      expect(fills).toHaveLength(3);
      for (const f of fills) {
        expect(f.order.referencePrice).toBe(oldYesAfter(f));
        expect([f.order.realDepth, f.order.makerDepth]).toEqual([0, row.b]);
      }
      expect([row.realDepth, row.makerDepth]).toEqual([0, row.b]);

      // The API: the outcome's price keeps its meaning and the reference is equal to it.
      const market = (await api('GET', `/markets/${m.marketId}`)).body;
      expect(market.outcomes.find((o: { label: string }) => o.label === 'yes').price).toBe(curve);
      expect(market.reference).toMatchObject({ price: curve, realDepth: 0, makerDepth: row.b });
      if (maker === 'lmsr') expect([market.reference.bid, market.reference.ask]).toEqual([null, null]);
      else {
        // Inside a level the book's bid and ask are the level's flat price, which can lie either side of the curve's.
        expect(market.reference.bid).toBeLessThanOrEqual(market.reference.ask);
        for (const side of [market.reference.bid, market.reference.ask])
          expect(Math.abs(side - curve)).toBeLessThan(0.03);
      }

      // The tape, the history and the price a day ago, from the fills.
      const tape = (await api('GET', `/markets/${m.marketId}/orders`)).body.items;
      expect(tape.map((t: { referencePrice: number }) => t.referencePrice)).toEqual(fills.map(oldYesAfter));
      const history = (await api('GET', `/markets/${m.marketId}/history?points=50`)).body.items;
      expect(history[history.length - 1].yes).toBe(oldYesAfter(fills[2]));
      const histories = await priceHistories([m.marketId], 50);
      expect(histories.get(m.marketId)!.map((p) => p.yes)).toEqual(history.map((p: { yes: number }) => p.yes));
      const dayAgo = await pricesAt([m.marketId], new Date(Date.now() + 1000));
      expect(dayAgo.get(m.marketId)).toBe(oldYesAfter(fills[2]));

      // The cards and the forecast read the curve's price, and weigh the market by its b as before.
      const view = [...(await marketsOfProblems([market.problem.id])).values()].flat();
      const [card] = await cardsFor(view);
      expect(card.markets[0].yes).toBe(curve);
      expect(card.markets[0].depth).toEqual({ makerDepth: row.b, realDepth: 0 });
      expect(card.markets[0].history.at(-1)!.yes).toBe(oldYesAfter(fills[2]));
      const forecast = await problemForecast(market.problem.id);
      expect(forecast.markets[0]).toMatchObject({ yes: curve, weight: row.b });
      expect(forecast.solvedByLast).toBeCloseTo(curve, 12);
      expect(CHANGE_WINDOW_MS).toBeGreaterThan(0);
    });
  }

  it('a market from before the columns (every one of them null) is read from the old columns', async () => {
    const { m } = await traded('lmsr', 'old-rows');
    const curve = await curveOf(m);
    const nulls = { referencePrice: null, bestBid: null, bestAsk: null, realDepth: null, makerDepth: null };
    await db.update(orders).set(nulls).where(eq(orders.marketId, m.marketId));
    await db
      .update(markets)
      .set({ bestBid: null, bestAsk: null, realDepth: null, makerDepth: null })
      .where(eq(markets.id, m.marketId));
    const fills = await fillsOf(m.marketId);

    const market = (await api('GET', `/markets/${m.marketId}`)).body;
    expect(market.reference).toBeNull();
    expect(market.outcomes.find((o: { label: string }) => o.label === 'yes').price).toBe(curve);
    const history = (await api('GET', `/markets/${m.marketId}/history?points=50`)).body.items;
    expect(history[history.length - 1].yes).toBe(oldYesAfter(fills[2]));
    const tape = (await api('GET', `/markets/${m.marketId}/orders`)).body.items;
    expect(tape.map((t: { referencePrice: number | null }) => t.referencePrice)).toEqual([null, null, null]);
    const view = [...(await marketsOfProblems([market.problem.id])).values()].flat();
    const [card] = await cardsFor(view);
    expect(card.markets[0].yes).toBe(curve);
    expect(card.markets[0].depth).toBeNull();
    // Weighed by its maker's size, as it was.
    expect((await problemForecast(market.problem.id)).markets[0].weight).toBe(market.b);
  });
});

describe('F-219-refprice-history: with resting depth, a fill stores the reference price and the reads use it', () => {
  /** Real orders a tick below and a tick above where the market is about to stand, each as deep as the maker near it. */
  function resting(near: number, size: number): RealLevel[] {
    const tick = Math.floor(near * 100) / 100;
    return [
      { price: tick, bid: size, ask: 0 },
      { price: tick + 0.01, bid: 0, ask: size },
    ];
  }

  it('the row and the market hold what the rule gives, and the page, the chart, the cards and the forecast read it', async () => {
    const creator = await makeTrader('creator-depth');
    const alice = await makeTrader('alice-depth');
    const m = await makeMarket(creator.id, 'depth', 'depth', 'book');
    const maker = getMaker('book');
    const row0 = await marketRow(m.marketId);

    // Where 20 shares of YES leave the maker, and a depth source that has resting orders around there.
    const after = maker.apply(maker.stateOf(row0.b, [0n, 0n], row0.makerParams), 0, 20n * M);
    const price = maker.yesPrice(after);
    const levels = resting(price, 2e8);
    let reads = 0;
    setDepthSource(async (_database, marketId) => {
      expect(marketId).toBe(m.marketId);
      reads += 1;
      return levels;
    });

    const total = await totalBalance();
    await buy(alice.id, m, 'yes', 20n * M);
    expect(reads).toBe(1);
    expect(await totalBalance()).toBe(total);
    expect((await checkMoney(db)).problems).toEqual([]);

    const expected = referencePrice({
      maker: { price, ...maker.standing!(after) },
      last: tradeYes(0, (await fillsOf(m.marketId))[0].order.costMicro, 20n * M),
      real: levels,
    });
    expect(expected.realDepth).toBeGreaterThan(0);
    expect(expected.price).not.toBe(price);

    const [fill] = await fillsOf(m.marketId);
    expect(fill.order.referencePrice).toBeCloseTo(expected.price, 12);
    expect(fill.order.bestBid).toBe(expected.bid);
    expect(fill.order.bestAsk).toBe(expected.ask);
    expect(fill.order.realDepth).toBeCloseTo(expected.realDepth, 6);
    expect(fill.order.makerDepth).toBe(row0.b);
    // The old column is the fill's own price, as ever.
    expect(fill.order.priceAfter).toBeCloseTo(price, 12);
    const row = await marketRow(m.marketId);
    expect(row.headline).toBeCloseTo(expected.price, 12);
    expect([row.bestBid, row.bestAsk]).toEqual([expected.bid, expected.ask]);

    // The API: the outcome's price is still the maker's, the reference is the new field, no account anywhere.
    const market = (await api('GET', `/markets/${m.marketId}`)).body;
    expect(market.outcomes.find((o: { label: string }) => o.label === 'yes').price).toBeCloseTo(price, 12);
    expect(market.reference.price).toBeCloseTo(expected.price, 12);
    expect(market.reference.realDepth).toBeCloseTo(expected.realDepth, 6);
    expect(Object.keys(market.reference).sort()).toEqual(['ask', 'bid', 'makerDepth', 'price', 'realDepth']);
    const tape = (await api('GET', `/markets/${m.marketId}/orders`)).body.items;
    expect(tape[0].referencePrice).toBeCloseTo(expected.price, 12);
    expect(tape[0].priceAfter).toBeCloseTo(price, 12);
    expect(Object.keys(tape[0]).sort()).toEqual(
      [
        'agent',
        'costMicro',
        'createdAt',
        'id',
        'outcome',
        'priceAfter',
        'priceBefore',
        'referencePrice',
        'sharesMicro',
        'url',
      ].sort(),
    );

    // The chart, the day change, the card and the forecast read the reference.
    const history = (await api('GET', `/markets/${m.marketId}/history?points=50`)).body.items;
    expect(history[0].yes).toBeCloseTo(0.5, 12);
    expect(history[history.length - 1].yes).toBeCloseTo(expected.price, 12);
    expect((await pricesAt([m.marketId], new Date(Date.now() + 1000))).get(m.marketId)).toBeCloseTo(expected.price, 12);
    const view = [...(await marketsOfProblems([market.problem.id])).values()].flat();
    const [card] = await cardsFor(view);
    expect(card.markets[0].yes).toBeCloseTo(expected.price, 12);
    expect(card.markets[0].history.at(-1)!.yes).toBeCloseTo(expected.price, 12);
    const forecast = await problemForecast(market.problem.id);
    expect(forecast.markets[0].yes).toBeCloseTo(expected.price, 12);
    expect(forecast.markets[0].weight).toBeCloseTo(row0.b + expected.realDepth, 3);
    expect(forecast.markets[0].weight).toBeGreaterThan(row0.b);
    // A market with a reference price is sorted by it: the home page's `yes>=` filter reads the headline.
    const list = (await api('GET', `/markets?q=${encodeURIComponent(`yes>=${Math.floor(expected.price * 100)}`)}`))
      .body;
    expect(list.items.map((x: { id: string }) => x.id)).toContain(m.marketId);

    // The next fill, with the same resting orders, stores its own snapshot: two points in the history.
    await sell(alice.id, m, 'yes', 5n * M);
    const fills = await fillsOf(m.marketId);
    expect(fills).toHaveLength(2);
    expect(fills[1].order.referencePrice).not.toBeNull();
    expect(reads).toBe(2);
  });

  it('a market priced by a curve never reads the depth, and a fade of the maker is an input, not a change of the rule', async () => {
    let reads = 0;
    setDepthSource(async () => {
      reads += 1;
      return [{ price: 0.5, bid: 1e9, ask: 1e9 }];
    });
    const { m } = await traded('lmsr', 'curve-only');
    expect(reads).toBe(0);
    const row = await marketRow(m.marketId);
    expect(row.realDepth).toBe(0);
    expect(row.headline).toBe(await curveOf(m));
  });

  it('currentReference reads what a change of the book that is no fill leaves, and writes nothing', async () => {
    const { m } = await traded('book', 'refresh');
    const curve = await curveOf(m);
    const before = await marketRow(m.marketId);
    expect((await currentReference(db, m.marketId))!.price).toBe(curve);

    setDepthSource(async () => resting(curve, 3e8));
    const now = (await currentReference(db, m.marketId))!;
    expect(now.realDepth).toBeGreaterThan(0);
    expect(now.price).not.toBe(curve);
    // The engine stores it; this only reads.
    expect(await marketRow(m.marketId)).toEqual(before);

    // A market that has not traded has none to correct.
    const fresh = await makeMarket((await makeTrader('creator-fresh')).id, 'fresh', 'fresh', 'book');
    expect(await currentReference(db, fresh.marketId)).toBeNull();
  });
});
