import { asc, eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, markets, orders, outcomes, settings } from '@/db/schema';
import { buildBook, boundaryPositions, reach } from '@/lib/book';
import { decodeBook, encodeBook, encodeRecipe } from '@/lib/book-params';
import { makerValueMicro, previewVoid, quote, resolve, trade, voidMarket } from '@/server/engine';
import { EngineError } from '@/server/errors';
import { checkMoney } from '@/server/money-check';
import { CREATOR_FEE_SHARE_BPS_KEY, TRADE_FEE_BPS_KEY } from '@/server/settings';
import { api, personWithToken } from './api-client';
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
 * Issue #219, step 7 of `specs/market-maker.md` (section 9): the book as the market maker of a market, behind an admin
 * setting. The default stays the LMSR, so no existing market changes. A book market is priced from the levels stored
 * when it opened (`markets.maker_params`), in integers, and holds the LMSR's cash at every level boundary and a little
 * more in between. The pure maths is `tests/unit/book.test.ts` and `tests/unit/book-order.test.ts`; every maker
 * also runs `tests/unit/maker-conformance.test.ts` and the money model (`money-model.test.ts`).
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const MAX = 10n ** 15n;
const M = 1_000_000n;

type Side = 'yes' | 'no';
type Market = Awaited<ReturnType<typeof makeMarket>>;
const outcomeOf = (m: Market, side: Side) => (side === 'yes' ? m.yes : m.no);
const buy = (accountId: string, m: Market, side: Side, shares: bigint) =>
  trade(accountId, m.marketId, outcomeOf(m, side), shares, MAX, null, db);
const sell = (accountId: string, m: Market, side: Side, shares: bigint) =>
  trade(accountId, m.marketId, outcomeOf(m, side), -shares, MAX, null, db);

const marketRow = async (id: string) => (await db.select().from(markets).where(eq(markets.id, id)))[0];
const makerBalance = async (m: Market) => balanceOf((await marketRow(m.marketId)).makerAccountId);
const sharesOf = async (m: Market): Promise<bigint[]> =>
  (await db.select().from(outcomes).where(eq(outcomes.marketId, m.marketId)).orderBy(asc(outcomes.ordinal))).map(
    (o) => o.sharesMicro,
  );

async function setFee(feeBps: number): Promise<void> {
  for (const [key, value] of [
    [TRADE_FEE_BPS_KEY, feeBps],
    [CREATOR_FEE_SHARE_BPS_KEY, 0],
  ] as const) {
    await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  }
}

/** A new market of the given maker, with a creator of its own so that each has the collateral. */
async function marketOf(maker: string, slug: string) {
  const creator = await makeTrader(`creator-${slug}`);
  const m = await makeMarket(creator.id, slug, slug, maker);
  return { creator, m };
}

async function admin() {
  const a = await makeTrader('admin', 0n);
  await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, a.id));
  return a;
}

/**
 * The market with the same levels and no cap of levels for one order (980 are more than the whole book), so that only
 * the end of the book stops an order: how a test reaches the end without the many orders a cap would need.
 */
async function uncapped(m: Market) {
  const row = await marketRow(m.marketId);
  const params = encodeBook(buildBook(row.b, { maxLevels: 980 }));
  await db.update(markets).set({ makerParams: params }).where(eq(markets.id, m.marketId));
  return marketRow(m.marketId);
}

/** The cash of the book at each level boundary above the opening, as the stored levels add up: `P_k`. */
function cumulative(levels: { size: bigint; cost: bigint }[]): { at: bigint; cash: bigint }[] {
  let at = 0n;
  let cash = 0n;
  return levels.map((r) => ({ at: (at += r.size), cash: (cash += r.cost) }));
}

describe('the book as a market maker (issue #219)', () => {
  it('F-219-book-maker-flag: the LMSR is the default; the book is an admin setting, stored as integers, and a market keeps its own', async () => {
    const creator = await makeTrader('creator', 5_000n * M);
    const first = await makeMarket(creator.id, 'before-the-flag');
    const before = await marketRow(first.marketId);
    expect([before.maker, before.makerParams]).toEqual(['lmsr', null]);

    // The admin setting is the flag: the book is one of the makers there are, and nothing else selects it.
    const root = await personWithToken('root', ['read', 'trade', 'admin']);
    const allowed = await api('GET', '/admin/settings', { token: root.token });
    expect(allowed.body.allowed.defaultMarketMaker).toContain('book');
    expect(allowed.body.defaultMarketMaker).toBe('lmsr');
    const set = await api('PATCH', '/admin/settings', { token: root.token, body: { defaultMarketMaker: 'book' } });
    expect(set.status).toBe(200);

    const second = await makeMarket(creator.id, 'after-the-flag');
    const row = await marketRow(second.marketId);
    expect(row.maker).toBe('book');
    // The same size as the LMSR gives for the same collateral, and the maker holds exactly the collateral at the
    // opening.
    expect(row.b).toBe(before.b);
    expect(row.collateralMicro).toBe(before.collateralMicro);
    expect(await makerBalance(second)).toBe(row.collateralMicro);
    expect(await makerValueMicro(second.marketId)).toBe(row.collateralMicro);

    // What is stored with the market is the recipe of its levels, a few numbers; the levels are 490 a side for 0.1%
    // steps to 99%, with no cap on the levels one order may take, and they are the ones `buildBook` makes, as stored whole before.
    expect(row.makerParams).toBe(encodeRecipe());
    expect(row.makerParams!.length).toBeLessThan(100);
    expect(decodeBook(row.makerParams!, row.b)).toEqual(decodeBook(encodeBook(buildBook(row.b)), row.b));
    expect(decodeBook(row.makerParams!, row.b).up).toHaveLength(490);
    expect(decodeBook(row.makerParams!, row.b).down).toHaveLength(490);
    expect(decodeBook(row.makerParams!, row.b).maxLevels).toBeUndefined();
    const book = decodeBook(row.makerParams!, row.b);
    const built = buildBook(row.b);
    expect(book).toEqual(built);

    // The first market did not change, and the setting back to the LMSR gives a market with no levels.
    expect(await marketRow(first.marketId)).toEqual(before);
    await api('PATCH', '/admin/settings', { token: root.token, body: { defaultMarketMaker: 'lmsr' } });
    const third = await marketRow((await makeMarket(creator.id, 'back-to-lmsr')).marketId);
    expect([third.maker, third.makerParams]).toEqual(['lmsr', null]);
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-219-book-maker-twin: a twin market run with the same orders has the same balances at every level boundary', async () => {
    // One order from the opening to a level boundary: the book charges what the LMSR charges, to the micro-unit, for
    // the trader, the maker and the market's share counts, on both sides of the opening. The opening is boundary 490
    // of 980: the picks are around it, and an order may take any number of levels.
    const probe = await marketOf('book', 'probe');
    const probeRow = await marketRow(probe.m.marketId);
    const boundaries = boundaryPositions(decodeBook(probeRow.makerParams!, probeRow.b));
    const picks = [240, 241, 300, 450, 489, 491, 492, 520, 600, 739, 740];
    for (const index of picks) {
      const at = boundaries[index];
      const side: Side = at > 0n ? 'yes' : 'no';
      const shares = at > 0n ? at : -at;
      const runs: Record<string, { cost: bigint; trader: bigint; maker: bigint; shares: bigint[] }> = {};
      for (const maker of ['lmsr', 'book']) {
        const { m } = await marketOf(maker, `level boundary-${index}-${maker}`);
        const trader = await makeTrader(`trader-${index}-${maker}`);
        const fill = await buy(trader.id, m, side, shares);
        runs[maker] = {
          cost: fill.costMicro,
          trader: await balanceOf(trader.id),
          maker: await makerBalance(m),
          shares: await sharesOf(m),
        };
      }
      expect(runs.book, `level boundary ${index} (${at})`).toEqual(runs.lmsr);
    }

    // A walk up the book, seven levels at a time, and back down. At each of those level boundaries the book's maker
    // holds exactly the collateral and the cash of that level boundary, whatever the path; the LMSR twin's holds the
    // same, plus what its rounding of each order kept, at most one micro-unit an order.
    const lmsr = await marketOf('lmsr', 'walk-lmsr');
    const lad = await marketOf('book', 'walk-book');
    const row = await marketRow(lad.m.marketId);
    const stops = cumulative([...decodeBook(row.makerParams!, row.b).up]).filter((_, i) => (i + 1) % 7 === 0);
    const walkers = { lmsr: await makeTrader('walker-lmsr'), book: await makeTrader('walker-book') };
    const start = await balanceOf(walkers.book.id);
    const collateral = row.collateralMicro;
    let count = 0;
    let previous = 0n;
    const walk: [bigint, bigint][] = [];
    for (const { at, cash } of stops) {
      walk.push([at - previous, cash]);
      previous = at;
    }
    const checkBoundary = async (cash: bigint, label: string) => {
      const bookMaker = await makerBalance(lad.m);
      expect(bookMaker, label).toBe(collateral + cash);
      const kept = (await makerBalance(lmsr.m)) - bookMaker;
      expect(kept >= 0n && kept <= BigInt(count), `${label}: the LMSR twin kept ${kept} of ${count} orders`).toBe(true);
      expect(await sharesOf(lad.m), label).toEqual(await sharesOf(lmsr.m));
    };
    for (const [i, [size]] of walk.entries()) {
      await buy(walkers.lmsr.id, lmsr.m, 'yes', size);
      await buy(walkers.book.id, lad.m, 'yes', size);
      count += 1;
      await checkBoundary(stops[i].cash, `up to level boundary ${(i + 1) * 7}`);
    }
    for (let i = walk.length - 1; i >= 0; i -= 1) {
      await sell(walkers.lmsr.id, lmsr.m, 'yes', walk[i][0]);
      await sell(walkers.book.id, lad.m, 'yes', walk[i][0]);
      count += 1;
      await checkBoundary(i === 0 ? 0n : stops[i - 1].cash, `down to level boundary ${i * 7}`);
    }
    // A round trip through every level costs the trader nothing at the book: it is back where it started, and the
    // maker holds the collateral and no more. The LMSR twin kept the rounding of its orders.
    expect(await balanceOf(walkers.book.id)).toBe(start);
    expect(await makerBalance(lad.m)).toBe(collateral);
    expect(await balanceOf(walkers.lmsr.id)).toBeLessThanOrEqual(start);
    expect((await checkMoney(db)).problems).toEqual([]);
  }, 240_000);

  it('F-219-book-maker-invariants: on random orders the books add up, b and the levels never change, and the maker covers every claim', async () => {
    let redeemed = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            who: fc.constantFrom(0, 1),
            side: fc.constantFrom<Side>('yes', 'no'),
            sell: fc.boolean(),
            size: fc.oneof(
              fc.integer({ min: 1, max: 5_000 }),
              fc.integer({ min: 1_000, max: 20_000_000 }),
              fc.integer({ min: 20_000_000, max: 700_000_000 }),
            ),
          }),
          { minLength: 4, maxLength: 14 },
        ),
        fc.constantFrom(0, 100),
        async (ops, feeBps) => {
          await resetDatabase();
          await setFee(feeBps);
          const { m } = await marketOf('book', 'invariants');
          const people = [await makeTrader('t0'), await makeTrader('t1')];
          const granted = await totalBalance();
          const opened = await marketRow(m.marketId);
          const held = [
            { yes: 0n, no: 0n },
            { yes: 0n, no: 0n },
          ];
          for (const op of ops) {
            const mine = held[op.who];
            const sells = op.sell && mine[op.side] > 0n;
            const shares = sells
              ? -(BigInt(op.size) < mine[op.side] ? BigInt(op.size) : mine[op.side])
              : BigInt(op.size);
            const before = { total: await totalBalance(), shares: await sharesOf(m), maker: await makerBalance(m) };
            const count = (await marketRow(m.marketId)).orderCount;
            try {
              const fill = await trade(people[op.who].id, m.marketId, outcomeOf(m, op.side), shares, MAX, null, db);
              redeemed += fill.redeemedPairsMicro > 0n ? 1 : 0;
              mine[op.side] += shares;
              const pairs = mine.yes < mine.no ? mine.yes : mine.no;
              mine.yes -= pairs;
              mine.no -= pairs;
            } catch (err) {
              // Past the last level, or more levels than one order may take: refused, and nothing is written.
              expect(err).toBeInstanceOf(EngineError);
              expect((err as EngineError).code).toBe('invalid_size');
              expect(await sharesOf(m)).toEqual(before.shares);
              expect(await makerBalance(m)).toBe(before.maker);
              expect((await marketRow(m.marketId)).orderCount).toBe(count);
            }
            // 3 and 11: every balance and the pool are conserved, and the maker covers what the better outcome pays.
            expect(await totalBalance()).toBe(granted);
            const row = await marketRow(m.marketId);
            const [yes, no] = await sharesOf(m);
            expect(await makerBalance(m)).toBeGreaterThanOrEqual((yes > no ? yes : no) + row.feePotMicro);
            // 4: the size and the levels a market opened with are the ones it is priced from, whatever was traded.
            expect([row.b, row.makerParams, row.maker]).toEqual([opened.b, opened.makerParams, 'book']);
            expect((await checkMoney(db)).problems).toEqual([]);
          }
          // 11: it ends, and every winner is paid from what the maker holds; nothing is minted.
          expect(await resolve(m.marketId, 'yes', null, db)).toBe(true);
          expect(await totalBalance()).toBe(granted);
          expect(await makerBalance(m)).toBe(0n);
          expect((await checkMoney(db)).problems).toEqual([]);
        },
      ),
      { numRuns: 10 },
    );
    // The sequences close pairs: the properties hold with redeems in them, not without.
    expect(redeemed).toBeGreaterThan(0);
  }, 240_000);

  it('F-219-book-maker-beyond: an order past the last level is refused and writes nothing; the last level itself is fine', async () => {
    const { m } = await marketOf('book', 'beyond');
    const row = await uncapped(m);
    const { up, down } = reach(decodeBook(row.makerParams!, row.b));
    const alice = await makeTrader('alice', 5_000n * M);
    const snapshot = async () => ({
      balance: await balanceOf(alice.id),
      maker: await makerBalance(m),
      shares: await sharesOf(m),
      orders: (await db.select().from(orders).where(eq(orders.marketId, m.marketId))).length,
    });
    const refused = async (side: Side, shares: bigint) => {
      const before = await snapshot();
      const err = await buy(alice.id, m, side, shares).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(EngineError);
      expect((err as EngineError).code).toBe('invalid_size');
      expect(await snapshot()).toEqual(before);
    };
    await refused('yes', up + 1n);
    await refused('no', down + 1n);
    // The quote refuses the same order (the trade box asks it).
    await expect(quote(m.marketId, m.yes, up + 1n, db, alice.id)).rejects.toMatchObject({ code: 'invalid_size' });
    // An order that ends at the last level boundary goes through, and the next one micro-share further is refused.
    await buy(alice.id, m, 'yes', up);
    await refused('yes', 1n);
    // The way back is open: a sale takes the position down from the last level.
    await sell(alice.id, m, 'yes', 10n * M);
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-219-book-maker-whole-book: a market order may walk the whole book, and is refused only past 99%', async () => {
    const { m } = await marketOf('book', 'whole-book');
    const row = await marketRow(m.marketId);
    const { up } = reach(decodeBook(row.makerParams!, row.b));
    const alice = await makeTrader('alice-whole', 5_000n * M);
    expect((await quote(m.marketId, m.yes, 10n * M, db)).maxSharesMicro).toBe(up);
    await expect(quote(m.marketId, m.yes, up + 1n, db, alice.id)).rejects.toMatchObject({ code: 'invalid_size' });
    await buy(alice.id, m, 'yes', up);
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-219-book-maker-limit: a quote names the most one order still takes, and an order past it is refused saying the same size, on the API too (a book stored with a cap of 250 levels keeps it)', async () => {
    const { m } = await marketOf('book', 'limit-book');
    const twin = await marketOf('lmsr', 'limit-lmsr');
    const first = await marketRow(m.marketId);
    await db
      .update(markets)
      .set({ makerParams: encodeBook(buildBook(first.b, { maxLevels: 250 })) })
      .where(eq(markets.id, m.marketId));
    const row = await marketRow(m.marketId);
    const at = boundaryPositions(decodeBook(row.makerParams!, row.b));
    const n = (at.length - 1) / 2;
    const alice = await makeTrader('alice-limit', 5_000n * M);
    const person = await personWithToken('limit-agent', ['read', 'trade']);
    const quoteOf = (id: string, sharesMicro: bigint) =>
      api('POST', `/markets/${id}/quote`, {
        token: person.token,
        body: { outcome: 'yes', sharesMicro: sharesMicro.toString() },
      });

    // Any quote carries the bound: from the opening one order takes 250 levels, up for a buy of YES, down for a sale.
    const small = await quoteOf(m.marketId, 10n * M);
    expect(small.status).toBe(200);
    expect(small.body.maxSharesMicro).toBe(at[n + 250].toString());
    expect((await quote(m.marketId, m.yes, 10n * M, db)).maxSharesMicro).toBe(at[n + 250]);
    expect((await quote(m.marketId, m.yes, -10n * M, db)).maxSharesMicro).toBe(at[n - 250]);
    // An LMSR market has no end: the field is there, and null.
    const lmsrQuote = await quoteOf(twin.m.marketId, 10n * M);
    expect(lmsrQuote.status).toBe(200);
    expect(lmsrQuote.body.maxSharesMicro).toBeNull();
    // After a trade the bound is what 250 levels reach from where the position is, inside its level.
    await buy(alice.id, m, 'yes', 100n * M);
    const level = at.filter((x) => x <= 100n * M).length - 1;
    const left = (at[level + 250] - 100n * M).toString();
    expect((await quoteOf(m.marketId, 10n * M)).body.maxSharesMicro).toBe(left);

    // A 900-share buy takes more than 250 levels: refused, the largest order that works in the message and details.
    const over = await quoteOf(m.marketId, 900n * M);
    expect(over.status).toBe(400);
    expect(over.body.error.code).toBe('invalid_size');
    expect(over.body.error.details).toMatchObject({ sharesMicro: (900n * M).toString(), maxSharesMicro: left });
    expect(over.body.error.details.priceAfter).toBeCloseTo(0.916, 2);
    expect(over.body.error.message).toMatch(
      /^one order takes a piece of at most 250 price levels: from here at most \d+\.\d\d shares of YES can be bought in one order/,
    );
    // The order is refused the same way, and an order of exactly that size goes through.
    const order = await api('POST', `/markets/${m.marketId}/orders`, {
      token: person.token,
      body: { outcome: 'yes', sharesMicro: (900n * M).toString(), maxCostMicro: (10n ** 15n).toString() },
    });
    expect(order.status).toBe(400);
    expect(order.body.error.details.maxSharesMicro).toBe(left);
    await buy(alice.id, m, 'yes', BigInt(left));

    // Where the end of the book is what stops an order (the same levels without the cap): 99% and 1%.
    const whole = await uncapped(m);
    const { up } = reach(decodeBook(whole.makerParams!, whole.b));
    const toEnd = (up - 100n * M - BigInt(left)).toString();
    expect((await quoteOf(m.marketId, 10n * M)).body.maxSharesMicro).toBe(toEnd);
    const past = await quoteOf(m.marketId, 900n * M);
    expect(past.status).toBe(400);
    expect(past.body.error.details).toMatchObject({ sharesMicro: (900n * M).toString(), maxSharesMicro: toEnd });
    expect(past.body.error.details.priceAfter).toBeCloseTo(0.99, 3);
    expect(past.body.error.message).toMatch(
      /^the book ends at 99% and 1%: from here at most \d+\.\d\d shares of YES can be bought/,
    );
    await buy(alice.id, m, 'yes', BigInt(toEnd));
    // At the end nothing more can be bought; the answer says so, with a limit of 0.
    const end = await quoteOf(m.marketId, M);
    expect(end.status).toBe(400);
    expect(end.body.error.details.maxSharesMicro).toBe('0');
    expect(end.body.error.message).toContain('no more YES can be bought');
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-219-book-maker-resolve: a resolution pays the winners one a share and returns the rest to the creator, for either verdict', async () => {
    for (const verdict of ['yes', 'no'] as const) {
      const { creator, m } = await marketOf('book', `resolve-${verdict}`);
      const [alice, bob] = [await makeTrader(`alice-${verdict}`), await makeTrader(`bob-${verdict}`)];
      const total = await totalBalance();
      await buy(alice.id, m, 'yes', 120n * M);
      await buy(bob.id, m, 'no', 45n * M);
      await sell(alice.id, m, 'yes', 30n * M);
      const starts = {
        creator: await balanceOf(creator.id),
        alice: await balanceOf(alice.id),
        bob: await balanceOf(bob.id),
      };
      const pool = await makerBalance(m);
      const claim = verdict === 'yes' ? 90n * M : 45n * M;
      // The maker holds what it needs to pay the winners, whichever side wins (3 and 11).
      expect(pool).toBeGreaterThanOrEqual(claim);

      expect(await resolve(m.marketId, verdict, null, db)).toBe(true);
      expect(await balanceOf(alice.id)).toBe(starts.alice + (verdict === 'yes' ? 90n * M : 0n));
      expect(await balanceOf(bob.id)).toBe(starts.bob + (verdict === 'no' ? 45n * M : 0n));
      // What the maker had left goes back to the creator, who lost at most the collateral.
      expect(await balanceOf(creator.id)).toBe(starts.creator + pool - claim);
      expect(await makerBalance(m)).toBe(0n);
      expect(await totalBalance()).toBe(total);
      // A second resolution changes nothing.
      expect(await resolve(m.marketId, verdict, null, db)).toBe(false);
      expect((await checkMoney(db)).problems).toEqual([]);
    }
  });

  it('F-219-book-maker-void: a void gives every account back what it paid net of what it was paid, with a fee and with pairs closed', async () => {
    await setFee(100);
    const { creator, m } = await marketOf('book', 'void');
    const [alice, bob, carol] = [await makeTrader('alice'), await makeTrader('bob'), await makeTrader('carol')];
    const starts = {
      creator: await balanceOf(creator.id),
      alice: await balanceOf(alice.id),
      bob: await balanceOf(bob.id),
      carol: await balanceOf(carol.id),
    };
    const total = await totalBalance();
    await buy(alice.id, m, 'yes', 100n * M);
    await buy(alice.id, m, 'no', 40n * M);
    await buy(bob.id, m, 'no', 80n * M);
    await sell(bob.id, m, 'no', 20n * M);
    await buy(carol.id, m, 'yes', 3n * M);

    const boss = await admin();
    const plan = await previewVoid(m.marketId, boss.id, db);
    expect(plan.shortfallMicro).toBe(0n);
    const voided = await voidMarket(m.marketId, boss.id, 'a reason', db, 0n);
    expect(voided.shortfallMicro).toBe(0n);
    expect(await balanceOf(creator.id)).toBe(starts.creator + m.collateralMicro);
    expect(await balanceOf(alice.id)).toBe(starts.alice);
    expect(await balanceOf(bob.id)).toBe(starts.bob);
    expect(await balanceOf(carol.id)).toBe(starts.carol);
    expect(await makerBalance(m)).toBe(0n);
    expect(await totalBalance()).toBe(total);
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-219-book-maker-redeem: pairs close at exactly one a pair, the pool falls by the pairs and the price does not move', async () => {
    const lmsr = await marketOf('lmsr', 'redeem-lmsr');
    const lad = await marketOf('book', 'redeem-book');
    const alice = await makeTrader('alice');
    const carol = await makeTrader('carol');
    const results: Record<string, { cost: bigint; redeemed: bigint; held: bigint[]; pool: bigint }> = {};
    for (const [name, { m }] of [
      ['lmsr', lmsr],
      ['book', lad],
    ] as const) {
      await buy(alice.id, m, 'yes', 90n * M);
      const poolBefore = await makerBalance(m);
      const second = await buy(alice.id, m, 'no', 30n * M);
      results[name] = {
        cost: second.costMicro,
        redeemed: second.redeemedPairsMicro,
        held: await sharesOf(m),
        pool: poolBefore,
      };
      // The pairs are paid at 1, from the maker; both outcomes lose them in the market's share counts.
      expect(second.redeemedPairsMicro).toBe(30n * M);
      expect(results[name].held).toEqual([60n * M, 0n]);
      expect(await makerBalance(m)).toBe(poolBefore + second.costMicro - 30n * M);
    }
    expect(results.book.redeemed).toBe(results.lmsr.redeemed);
    expect(results.book.held).toEqual(results.lmsr.held);

    // The redeem does not move the price: the next order from the state it leaves costs what it costs at the net
    // position 60, whether or not the pairs had been closed; on the book, that is the stored levels' price.
    const bookPrice = await quote(lad.m.marketId, lad.m.yes, 5n * M, db, carol.id);
    const fresh = await marketOf('book', 'redeem-fresh');
    await buy(alice.id, fresh.m, 'yes', 60n * M);
    const same = await quote(fresh.m.marketId, fresh.m.yes, 5n * M, db, carol.id);
    expect(bookPrice.costMicro).toBe(same.costMicro);
    // The pool is the value of the state: its maker's balance is within one micro-unit an order of it (`checkMoney`).
    const pool = await makerBalance(lad.m);
    const value = await makerValueMicro(lad.m.marketId);
    expect(pool - value >= 0n && pool - value <= 3n).toBe(true);
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-219-book-maker-params: a market is priced from the levels it stored, and one that cannot be read is refused and reported', async () => {
    const { m } = await marketOf('book', 'stored');
    const alice = await makeTrader('alice');
    const same = await quote(m.marketId, m.yes, 10n * M, db, alice.id);

    // The levels are what is priced from: one level's cost raised by 1 micro-unit raises the order's cost with it.
    const row = await marketRow(m.marketId);
    // (A market opened with its levels written out is read as they are, whole.)
    const stored = decodeBook(row.makerParams!, row.b);
    const first = stored.up[0];
    const raised = { ...stored, up: [{ size: first.size, cost: first.cost + 1n }, ...stored.up.slice(1)] };
    await db
      .update(markets)
      .set({ makerParams: encodeBook(raised) })
      .where(eq(markets.id, m.marketId));
    const moved = await quote(m.marketId, m.yes, 10n * M, db, alice.id);
    expect(moved.costMicro).toBe(same.costMicro + 1n);

    // Unreadable text: a quote says so and writes nothing, and the money check names the market.
    await db.update(markets).set({ makerParams: '{not json' }).where(eq(markets.id, m.marketId));
    await expect(quote(m.marketId, m.yes, 10n * M, db, alice.id)).rejects.toMatchObject({ code: 'invalid_market' });
    const before = await totalBalance();
    await expect(buy(alice.id, m, 'yes', 10n * M)).rejects.toMatchObject({ code: 'invalid_market' });
    expect(await totalBalance()).toBe(before);
    expect(await balanceOf(alice.id)).toBe(STARTING_MICRO);
    const problems = (await checkMoney(db)).problems;
    expect(problems.some((p) => p.includes('stored') && p.includes('cannot value'))).toBe(true);
  });
});
