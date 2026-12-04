import { asc, eq, sql } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accounts, ledgerEntries, makerShadowFills, markets, orders, outcomes, positions, settings } from '@/db/schema';
import { cost } from '@/lib/lmsr';
import { orderCostMicro } from '@/lib/book-order';
import { resolve, trade } from '@/server/engine';
import { bookFor, bookShadowFailures, resetBookShadowFailures, shadowReport } from '@/server/book-shadow';
import { checkMoney } from '@/server/money-check';
import { CREATOR_FEE_SHARE_BPS_KEY, TRADE_FEE_BPS_KEY } from '@/server/settings';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

// The shadow computes through `orderCostMicro`; one test makes it throw to show that a trade does not notice.
vi.mock('@/lib/book-order', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/book-order')>();
  return { ...real, orderCostMicro: vi.fn(real.orderCostMicro) };
});
const computeShadow = vi.mocked(orderCostMicro);

/**
 * Issue #219, step 6 of `specs/market-maker.md` (section 9): shadow mode. Every real fill of an LMSR market also stores
 * what the book would have charged (`maker_shadow_fills`). Nothing moves: no balance, ledger row, order or position
 * differs from a run with the switch off, and a shadow that fails cannot fail the trade. The pure half (the book's
 * cost against the LMSR's on random sequences) is `tests/unit/book-order.test.ts`.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
  resetBookShadowFailures();
  computeShadow.mockClear();
}, 60_000);
afterEach(() => {
  delete process.env.BOOK_SHADOW;
  vi.restoreAllMocks();
});

const MAX = 10n ** 15n;
const M = 1_000_000n;

const marketRow = async (id: string) => (await db.select().from(markets).where(eq(markets.id, id)))[0];
const shadowRows = (marketId: string) =>
  db.select().from(makerShadowFills).where(eq(makerShadowFills.marketId, marketId)).orderBy(asc(makerShadowFills.seq));

async function setFee(feeBps: number): Promise<void> {
  for (const [key, value] of [
    [TRADE_FEE_BPS_KEY, feeBps],
    [CREATOR_FEE_SHARE_BPS_KEY, 0],
  ] as const) {
    await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  }
}

type Side = 'yes' | 'no';

/** The orders of the script below: who, which side, shares (negative: a sale). */
const SCRIPT: [string, Side, bigint][] = [
  ['alice', 'yes', 60n * M],
  ['bob', 'no', 25n * M],
  ['alice', 'yes', -20n * M],
  ['bob', 'yes', 30n * M],
  ['carol', 'yes', 10n * M],
  ['bob', 'no', 1_500n],
  ['alice', 'no', 400n * M],
  ['carol', 'no', 3n * M],
];

describe('book shadow mode (issue #219)', () => {
  it('F-219-shadow-rows: every fill has a row, in order, with the LMSR’s cost, the book’s and where on the book it started', async () => {
    const creator = await makeTrader('creator');
    const people = { alice: await makeTrader('alice'), bob: await makeTrader('bob'), carol: await makeTrader('carol') };
    const m = await makeMarket(creator.id, 'shadow-rows');
    const { book, hash } = bookFor((await marketRow(m.marketId)).b);

    let q: [bigint, bigint] = [0n, 0n];
    for (const [who, side, shares] of SCRIPT) {
      const index = side === 'yes' ? 0 : 1;
      const fill = await trade(
        people[who as keyof typeof people].id,
        m.marketId,
        index === 0 ? m.yes : m.no,
        shares,
        MAX,
        null,
        db,
      );
      const [row] = (await shadowRows(m.marketId)).slice(-1);
      expect(row.orderId, `${who} ${side} ${shares}`).toBe(fill.orderId);
      expect(row.positionMicro).toBe(q[0] - q[1]);
      expect(row.lmsrCostMicro).toBe(fill.costMicro);
      // What the book charges is a function of the share counts: written again here, from the levels.
      expect(row.bookCostMicro).toBe(orderCostMicro(book, q, index, shares));
      expect(row.bookHash).toBe(hash);
      q = [q[0] + (index === 0 ? shares : 0n), q[1] + (index === 1 ? shares : 0n)];
    }
    const rows = await shadowRows(m.marketId);
    expect(rows.map((r) => r.seq)).toEqual(SCRIPT.map((_, i) => i + 1));
    expect((await marketRow(m.marketId)).orderCount).toBe(SCRIPT.length);

    // The spec's step 6: the book holds at least what the LMSR does, to the rounding of each order, after every fill.
    const b = (await marketRow(m.marketId)).b;
    let bookCash = 0n;
    let lmsrCash = 0n;
    let at: [number, number] = [0, 0];
    rows.forEach((row, i) => {
      bookCash += row.bookCostMicro!;
      lmsrCash += row.lmsrCostMicro;
      const [who, side, shares] = SCRIPT[i];
      void who;
      at = side === 'yes' ? [at[0] + Number(shares), at[1]] : [at[0], at[1] + Number(shares)];
      expect(Number(bookCash), `after ${i + 1} fills`).toBeGreaterThanOrEqual(cost(at, b) - cost([0, 0], b) - 1e-3);
      expect(Number(bookCash - lmsrCash), `after ${i + 1} fills`).toBeGreaterThanOrEqual(-(i + 1));
    });
  });

  it('F-219-shadow-property: on random sequences of fills through the engine, the book’s cash stays at the LMSR’s or above after each fill, and the books add up', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            who: fc.constantFrom(0, 1),
            side: fc.constantFrom<Side>('yes', 'no'),
            sell: fc.boolean(),
            size: fc.oneof(fc.integer({ min: 1_000, max: 5_000_000 }), fc.integer({ min: 1_000_000, max: 90_000_000 })),
          }),
          { minLength: 3, maxLength: 12 },
        ),
        async (ops) => {
          await resetDatabase();
          const creator = await makeTrader('creator');
          const traders = [await makeTrader('t0'), await makeTrader('t1')];
          const m = await makeMarket(creator.id, 'shadow-property');
          const granted = await totalBalance();
          const b = (await marketRow(m.marketId)).b;
          const held = [
            { yes: 0n, no: 0n },
            { yes: 0n, no: 0n },
          ];
          let at: [number, number] = [0, 0];
          let fills = 0;
          for (const op of ops) {
            const mine = held[op.who];
            // A sale is of what the account holds, or a buy when it holds none.
            const sell = op.sell && mine[op.side] > 0n;
            const shares = sell
              ? -(BigInt(op.size) < mine[op.side] ? BigInt(op.size) : mine[op.side])
              : BigInt(op.size);
            await trade(traders[op.who].id, m.marketId, op.side === 'yes' ? m.yes : m.no, shares, MAX, null, db);
            fills += 1;
            mine[op.side] += shares;
            // Pairs are redeemed in the same fill: the share counts of the market fall by the pairs.
            const pairs = mine.yes < mine.no ? mine.yes : mine.no;
            mine.yes -= pairs;
            mine.no -= pairs;
            const row = (await db.select().from(outcomes).where(eq(outcomes.marketId, m.marketId))).sort(
              (x, y) => x.ordinal - y.ordinal,
            );
            at = [Number(row[0].sharesMicro), Number(row[1].sharesMicro)];

            const rows = await shadowRows(m.marketId);
            expect(rows).toHaveLength(fills);
            let bookCash = 0n;
            let lmsrCash = 0n;
            for (const r of rows) {
              bookCash += r.bookCostMicro ?? 0n;
              lmsrCash += r.lmsrCostMicro;
            }
            // Pairs closed by a redeem leave the share counts lower and the pool lower by the same: both makers pay
            // them out.
            const redeemed = (await db.select().from(orders).where(eq(orders.marketId, m.marketId))).reduce(
              (s, o) => s + o.redeemedMicro,
              0n,
            );
            const exact = cost(at, b) - cost([0, 0], b) + Number(redeemed);
            expect(Number(bookCash), `after ${fills} fills`).toBeGreaterThanOrEqual(exact - 1e-3);
            expect(Number(bookCash - lmsrCash), `after ${fills} fills`).toBeGreaterThanOrEqual(-fills);
          }
          expect((await checkMoney(db)).problems).toEqual([]);
          expect(await totalBalance()).toBe(granted);
        },
      ),
      { numRuns: 8 },
    );
  }, 240_000);

  it('F-219-shadow-nothing-moves: no balance, ledger row, order, position, share count or market figure differs from a run with the switch off', async () => {
    async function run(on: boolean) {
      await resetDatabase();
      process.env.BOOK_SHADOW = on ? '1' : '0';
      // A fee, so that the pot and the fee rows are in it too.
      await setFee(100);
      const creator = await makeTrader('creator');
      const people = {
        alice: await makeTrader('alice'),
        bob: await makeTrader('bob'),
        carol: await makeTrader('carol'),
      };
      const m = await makeMarket(creator.id, 'shadow-twin');
      for (const [who, side, shares] of SCRIPT) {
        await trade(
          people[who as keyof typeof people].id,
          m.marketId,
          side === 'yes' ? m.yes : m.no,
          shares,
          MAX,
          null,
          db,
        );
      }
      await resolve(m.marketId, 'yes', null, db);

      const handles = new Map((await db.select().from(accounts)).map((a) => [a.id, a.handle]));
      const labels = new Map((await db.select().from(outcomes)).map((o) => [o.id, o.label]));
      const orderRows = await db.select().from(orders).orderBy(asc(orders.createdAt));
      const orderNo = new Map(orderRows.map((o, i) => [o.id, i + 1]));
      const ledger = await db.select().from(ledgerEntries);
      const [market] = await db.select().from(markets);
      return {
        accounts: (await db.select().from(accounts)).map((a) => [a.handle, a.balanceMicro]).sort(),
        orders: orderRows.map((o) => [
          handles.get(o.accountId),
          labels.get(o.outcomeId),
          o.sharesMicro,
          o.costMicro,
          o.feeMicro,
          o.redeemedMicro,
          o.priceBefore,
          o.priceAfter,
        ]),
        ledger: ledger
          .map((l) =>
            [handles.get(l.accountId), l.reason, l.deltaMicro, l.orderId ? orderNo.get(l.orderId) : null].join('|'),
          )
          .sort(),
        positions: (await db.select().from(positions))
          .map((p) => [handles.get(p.accountId), labels.get(p.outcomeId), p.sharesMicro].join('|'))
          .sort(),
        outcomes: (await db.select().from(outcomes)).map((o) => [o.label, o.sharesMicro]).sort(),
        market: [market.status, market.volumeMicro, market.feePotMicro, market.orderCount, market.headline, market.b],
        total: await totalBalance(),
        shadow: (await db.select().from(makerShadowFills)).length,
      };
    }
    const on = await run(true);
    const off = await run(false);
    expect(on.shadow).toBe(SCRIPT.length);
    expect(off.shadow).toBe(0);
    const { shadow: _on, ...movesOn } = on;
    const { shadow: _off, ...movesOff } = off;
    void _on;
    void _off;
    expect(movesOn).toEqual(movesOff);
    expect(on.ledger.length).toBeGreaterThan(SCRIPT.length * 2);
  }, 120_000);

  it('F-219-shadow-contained: a shadow that cannot be computed, or stored, leaves the trade as it would have been', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const m = await makeMarket(creator.id, 'shadow-contained');
    const granted = await totalBalance();

    // 1. The computation throws: the fill is made, the shadow is not, a failure is counted, the next one is shadowed.
    computeShadow.mockImplementationOnce(() => {
      throw new Error('the book broke');
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = await trade(alice.id, m.marketId, m.yes, 10n * M, MAX, null, db);
    expect(first.replayed).toBe(false);
    expect(first.costMicro).toBeGreaterThan(0n);
    expect(await shadowRows(m.marketId)).toEqual([]);
    expect(bookShadowFailures()).toBe(1);
    expect(String(log.mock.calls[0][0])).toContain('book shadow failed');
    const second = await trade(alice.id, m.marketId, m.no, 4n * M, MAX, null, db);
    expect((await shadowRows(m.marketId)).map((r) => [r.seq, r.orderId])).toEqual([[2, second.orderId]]);
    expect((await marketRow(m.marketId)).orderCount).toBe(2);

    // 2. The row cannot be written (the fill's number is taken): the savepoint rolls back the row, and not the fill.
    await db.insert(makerShadowFills).values({
      orderId: first.orderId,
      marketId: m.marketId,
      seq: 3,
      positionMicro: 0n,
      lmsrCostMicro: 0n,
      bookCostMicro: 0n,
      bookHash: 'taken',
    });
    // The first order already has no row, so this one is for the third fill's seq; the third fill finds it taken.
    const third = await trade(alice.id, m.marketId, m.yes, 2n * M, MAX, null, db);
    expect(bookShadowFailures()).toBe(2);
    expect((await db.select().from(orders).where(eq(orders.id, third.orderId))).length).toBe(1);
    expect((await marketRow(m.marketId)).orderCount).toBe(3);

    // 3. The table is not there (the app was deployed before its migration): the same, and the trade goes through.
    await db.execute(sql`alter table maker_shadow_fills rename to maker_shadow_fills_away`);
    try {
      const fourth = await trade(alice.id, m.marketId, m.yes, 1n * M, MAX, null, db);
      expect(fourth.costMicro).toBeGreaterThan(0n);
      expect(bookShadowFailures()).toBe(3);
    } finally {
      await db.execute(sql`alter table maker_shadow_fills_away rename to maker_shadow_fills`);
    }
    expect((await marketRow(m.marketId)).orderCount).toBe(4);
    expect(await totalBalance()).toBe(granted);
    expect((await checkMoney(db)).problems).toEqual([]);
  });

  it('F-219-shadow-switch: with BOOK_SHADOW=0 nothing is stored; switched on later, only the later fills are, and the numbers go on', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const m = await makeMarket(creator.id, 'shadow-switch');
    process.env.BOOK_SHADOW = '0';
    await trade(alice.id, m.marketId, m.yes, 10n * M, MAX, null, db);
    await trade(alice.id, m.marketId, m.yes, 5n * M, MAX, null, db);
    expect(await shadowRows(m.marketId)).toEqual([]);
    expect(computeShadow).not.toHaveBeenCalled();

    process.env.BOOK_SHADOW = '1';
    await trade(alice.id, m.marketId, m.no, 3n * M, MAX, null, db);
    const rows = await shadowRows(m.marketId);
    expect(rows.map((r) => [r.seq, r.positionMicro])).toEqual([[3, 15n * M]]);
    // The book's price depends on the share counts and not on the fills before, so a late start is the same number.
    const { book } = bookFor((await marketRow(m.marketId)).b);
    expect(rows[0].bookCostMicro).toBe(orderCostMicro(book, [15n * M, 0n], 1, 3n * M));

    // The report says so: three orders, one fill with a shadow.
    const [report] = await shadowReport(db);
    expect([report.orders, report.fills, report.beyondBook]).toEqual([3, 1, 0]);
  });

  it('F-219-shadow-beyond: a fill that goes past the book’s last level (99%) is stored without a book cost, and counted', async () => {
    const creator = await makeTrader('creator');
    const rich = await makeTrader('rich', 5_000n * M);
    const m = await makeMarket(creator.id, 'shadow-beyond');
    const b = (await marketRow(m.marketId)).b;
    const { book } = bookFor(b);
    const top = book.up.reduce((s, r) => s + r.size, 0n);
    await trade(rich.id, m.marketId, m.yes, 10n * M, MAX, null, db);
    // One more fill that ends past the last level boundary: the LMSR takes it, the book could not.
    await trade(rich.id, m.marketId, m.yes, top, MAX, null, db);
    const rows = await shadowRows(m.marketId);
    expect(rows.map((r) => r.bookCostMicro !== null)).toEqual([true, false]);
    expect(rows[1].lmsrCostMicro).toBeGreaterThan(0n);
    expect(bookShadowFailures()).toBe(0);
    const [report] = await shadowReport(db);
    expect([report.orders, report.fills, report.beyondBook]).toEqual([2, 2, 1]);
    // The sums are over the fills the book took: the first.
    expect(report.lmsrMicro).toBe(rows[0].lmsrCostMicro);
    expect(report.bookMicro).toBe(rows[0].bookCostMicro);
  });

  it('F-219-shadow-admin: GET /admin/book-shadow is for admins, read-only, and lists the difference per market, the lowest running difference first', async () => {
    const creator = await makeTrader('creator');
    const alice = await makeTrader('alice');
    const calm = await makeMarket(creator.id, 'shadow-calm');
    const busy = await makeMarket(creator.id, 'shadow-busy');
    await trade(alice.id, calm.marketId, calm.yes, 5n * M, MAX, null, db);
    for (let i = 0; i < 5; i += 1)
      await trade(alice.id, busy.marketId, i % 2 === 0 ? busy.yes : busy.no, BigInt(3 + i) * M + 777n, MAX, null, db);

    const trader = await personWithToken('trader');
    expect((await api('GET', '/admin/book-shadow')).status).toBe(401);
    expect((await api('GET', '/admin/book-shadow', { token: trader.token })).status).toBe(403);
    const root = await personWithToken('root', ['read', 'trade', 'admin']);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await api(method, '/admin/book-shadow', { token: root.token, body: {} });
      expect(res.status, method).toBe(405);
      expect(res.headers.get('allow')).toBe('GET');
    }

    const res = await api('GET', '/admin/book-shadow', { token: root.token });
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(true);
    expect(res.body.items.map((i: { slug: string }) => i.slug.replace(/-\d{4}-\d{2}-\d{2}$/, '')).sort()).toEqual([
      'shadow-busy',
      'shadow-calm',
    ]);
    for (const item of res.body.items) {
      const rows = await shadowRows(item.marketId);
      const lmsr = rows.reduce((s, r) => s + r.lmsrCostMicro, 0n);
      const book = rows.reduce((s, r) => s + r.bookCostMicro!, 0n);
      expect(item).toMatchObject({
        orders: rows.length,
        fills: rows.length,
        beyondBook: 0,
        lmsrMicro: lmsr.toString(),
        bookMicro: book.toString(),
        differenceMicro: (book - lmsr).toString(),
      });
      // The lemma: never below the rounding of the orders.
      expect(BigInt(item.lowestRunningMicro)).toBeGreaterThanOrEqual(-BigInt(rows.length));
    }
    const lowest = res.body.items.map((i: { lowestRunningMicro: string }) => BigInt(i.lowestRunningMicro));
    expect(lowest[0] <= lowest[1]).toBe(true);

    process.env.BOOK_SHADOW = '0';
    expect((await api('GET', '/admin/book-shadow', { token: root.token })).body.enabled).toBe(false);
  });
});
