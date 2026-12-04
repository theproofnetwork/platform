import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, markets, outcomes, positions, restingOrders, submissions } from '@/db/schema';
import { migrateMarketsToBook, migrateMarketToBook } from '@/server/book-migration';
import { resolve, trade, voidMarket } from '@/server/engine';
import { EngineError } from '@/server/errors';
import { placeLimitOrder } from '@/server/limit-orders';
import { checkMoney } from '@/server/money-check';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * Issue #219: an admin moves a running LMSR market to the book. Money is unchanged by design: every balance, position,
 * share count, the collateral, `b` and the fee pot are what they were, and the money check holds the maker's account to
 * the book's value from then on. One market or many, each in its own transaction; a market that cannot move is
 * skipped and the others go on; asking again changes nothing. The plan's maths is `tests/unit/book-migration.test.ts`.
 */

afterAll(closePool);
beforeEach(async () => {
  await resetDatabase();
}, 60_000);

const MAX = 10n ** 15n;
const M = 1_000_000n;

type Market = Awaited<ReturnType<typeof makeMarket>>;
const buy = (accountId: string, m: Market, side: 'yes' | 'no', shares: bigint) =>
  trade(accountId, m.marketId, side === 'yes' ? m.yes : m.no, shares, MAX, null, db);
const marketRow = async (id: string) => (await db.select().from(markets).where(eq(markets.id, id)))[0];

async function admin() {
  const root = await personWithToken('root', ['read', 'trade', 'admin']);
  await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, root.account.id));
  return root;
}

/** Everything that holds or counts money, to compare before and after a move. */
async function snapshot() {
  const balances = await db
    .select({ id: accounts.id, b: accounts.balanceMicro })
    .from(accounts)
    .orderBy(asc(accounts.id));
  const held = await db
    .select({ a: positions.accountId, o: positions.outcomeId, s: positions.sharesMicro })
    .from(positions)
    .orderBy(asc(positions.accountId), asc(positions.outcomeId));
  const counts = await db
    .select({ m: outcomes.marketId, o: outcomes.ordinal, s: outcomes.sharesMicro })
    .from(outcomes)
    .orderBy(asc(outcomes.marketId), asc(outcomes.ordinal));
  const money = await db
    .select({
      id: markets.id,
      b: markets.b,
      k: markets.collateralMicro,
      pot: markets.feePotMicro,
      status: markets.status,
    })
    .from(markets)
    .orderBy(asc(markets.id));
  const [escrow] = await db
    .select({ total: sql<string>`coalesce(sum(${restingOrders.escrowMicro}), 0)` })
    .from(restingOrders)
    .where(eq(restingOrders.status, 'open'));
  return { total: await totalBalance(), escrow: escrow.total, balances, held, counts, money };
}

async function expectMoneyHolds() {
  const report = await checkMoney(db);
  expect(report.problems).toEqual([]);
  expect(report.differenceMicro).toBe(0n);
}

/** An LMSR market with a few traders on both sides, the price away from 50% and from a level boundary. */
async function traded(slug: string) {
  const creator = await makeTrader(`creator-${slug}`);
  const m = await makeMarket(creator.id, slug, slug, 'lmsr');
  const a = await makeTrader(`a-${slug}`);
  const b = await makeTrader(`b-${slug}`);
  await buy(a.id, m, 'yes', 37n * M + 123_457n);
  await buy(b.id, m, 'no', 11n * M + 7n);
  await buy(a.id, m, 'yes', 3n * M + 999n);
  await trade(b.id, m.marketId, m.no, -(2n * M + 1n), MAX, null, db);
  return { m, a, b };
}

describe('F-219-migrate: an LMSR market moves to the book', () => {
  it('changes the maker and nothing that holds money; the money check passes before and after', async () => {
    const { m, a } = await traded('one');
    const root = await admin();
    await expectMoneyHolds();
    const before = await snapshot();

    const res = await api('POST', '/admin/markets/migrate-to-book', {
      token: root.token,
      body: { marketIds: [m.marketId] },
    });
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(1);
    expect(res.body.results[0]).toMatchObject({ marketId: m.marketId, status: 'migrated', code: null });
    expect(res.body.results[0].plan.snap).toBeLessThanOrEqual(0.0005 + 1e-9);

    const row = await marketRow(m.marketId);
    expect(row.maker).toBe('book');
    expect(JSON.parse(row.makerParams!)).toMatchObject({ v: 3 });
    expect(await snapshot()).toEqual(before);
    await expectMoneyHolds();

    // It trades as a book now: a market order, and a limit order that rests.
    const total = await totalBalance();
    await buy(a.id, m, 'yes', 2n * M);
    await buy(a.id, m, 'no', 5n * M);
    const placed = await placeLimitOrder(
      {
        accountId: a.id,
        marketId: m.marketId,
        outcome: 'yes',
        side: 'buy',
        sharesMicro: 4n * M,
        limitLevel: 5,
        idempotencyKey: null,
        via: null,
      },
      db,
    );
    expect(placed.order.status).toBe('open');
    expect(await totalBalance()).toBe(total);
    await expectMoneyHolds();
  });

  it('answers "already a book" when asked again, and changes nothing', async () => {
    const { m } = await traded('twice');
    const root = await admin();
    expect((await migrateMarketToBook(m.marketId, root.account.id, db)).status).toBe('migrated');
    const params = (await marketRow(m.marketId)).makerParams;
    const before = await snapshot();
    expect(await migrateMarketToBook(m.marketId, root.account.id, db)).toEqual({ status: 'already_book' });
    const again = await api('POST', '/admin/markets/migrate-to-book', {
      token: root.token,
      body: { marketIds: [m.marketId] },
    });
    expect(again.body.results[0]).toMatchObject({ status: 'skipped', code: 'already_book' });
    expect((await marketRow(m.marketId)).makerParams).toBe(params);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a resolved, a voided, a past-due and a decided market, and one past the book’s ends', async () => {
    const root = await admin();
    const boss = await makeTrader('boss', 0n);
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, boss.id));
    const resolved = (await traded('resolved')).m;
    await resolve(resolved.marketId, 'no', null, db);
    const voided = (await traded('voided')).m;
    await voidMarket(voided.marketId, boss.id, 'a reason', db, 0n);
    const due = (await traded('due')).m;
    await db
      .update(markets)
      .set({ dueAt: new Date(Date.now() - 1000) })
      .where(eq(markets.id, due.marketId));
    const decided = (await traded('decided')).m;
    await db.insert(submissions).values({
      challengeId: decided.challenge.id,
      verifierId: decided.verifier.id,
      accountId: root.account.id,
      repoUrl: 'https://github.com/x/y',
      commit: 'a'.repeat(40),
      sha256: 'b'.repeat(64),
      params: {},
      status: 'passed',
    });
    // Past 99%: about 700 shares of YES against b = 144.27.
    const creator = await makeTrader('creator-far');
    const far = await makeMarket(creator.id, 'far', 'far', 'lmsr');
    const whale = await makeTrader('whale');
    await buy(whale.id, far, 'yes', 700n * M);

    const expected: [Market, string][] = [
      [resolved, 'market_already_resolved'],
      [voided, 'market_not_open'],
      [due, 'market_closed'],
      [decided, 'market_not_open'],
      [far, 'invalid_market'],
    ];
    for (const [m, code] of expected) {
      const err = await migrateMarketToBook(m.marketId, root.account.id, db).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EngineError);
      expect((err as EngineError).code).toBe(code);
      expect((await marketRow(m.marketId)).maker).toBe('lmsr');
    }
    await expectMoneyHolds();
  });

  it('is for admins only', async () => {
    const { m } = await traded('admins');
    const person = await personWithToken('person', ['read', 'trade']);
    const post = await api('POST', '/admin/markets/migrate-to-book', {
      token: person.token,
      body: { marketIds: [m.marketId] },
    });
    const get = await api('GET', '/admin/markets/migrate-to-book', { token: person.token });
    expect([post.status, get.status]).toEqual([403, 403]);
    expect((await marketRow(m.marketId)).maker).toBe('lmsr');
  });
});

describe('F-219-migrate: many markets at once', () => {
  it('moves the eligible ones, skips the others with why, keeps the money, and is the same when sent again', async () => {
    const root = await admin();
    const first = (await traded('first')).m;
    const second = (await traded('second')).m;
    const creator = await makeTrader('creator-fresh');
    const fresh = await makeMarket(creator.id, 'fresh', 'fresh', 'lmsr'); // no trade: at 50%
    const book = await makeMarket(creator.id, 'born-book', 'born-book', 'book');
    const resolved = (await traded('ended')).m;
    await resolve(resolved.marketId, 'yes', null, db);
    const due = (await traded('late')).m;
    await db
      .update(markets)
      .set({ dueAt: new Date(Date.now() - 1000) })
      .where(eq(markets.id, due.marketId));
    const nobody = '00000000-0000-4000-8000-000000000000';

    // The list: every open LMSR market, with what a move would do; the past-due one says why it cannot move.
    const list = await api('GET', '/admin/markets/migrate-to-book', { token: root.token });
    expect(list.status).toBe(200);
    const listed = new Map(list.body.items.map((i: { marketId: string }) => [i.marketId, i]));
    expect([...listed.keys()].sort()).toEqual([first, second, fresh, due].map((m) => m.marketId).sort());
    expect(listed.get(due.marketId)).toMatchObject({ eligible: false, code: 'market_closed', plan: null });
    expect(listed.get(first.marketId)).toMatchObject({ eligible: true, code: null, maker: 'lmsr' });
    const one = await api('GET', `/admin/markets/migrate-to-book?marketId=${book.marketId}`, { token: root.token });
    expect(one.body.items).toEqual([expect.objectContaining({ eligible: false, code: 'already_book' })]);

    await expectMoneyHolds();
    const before = await snapshot();
    const ids = [first, book, resolved, second, due, fresh].map((m) => m.marketId).concat(nobody, first.marketId);
    const res = await api('POST', '/admin/markets/migrate-to-book', { token: root.token, body: { marketIds: ids } });
    expect(res.status).toBe(200);
    expect(
      res.body.results.map((r: { marketId: string; status: string; code: string | null }) => [
        r.marketId,
        r.status,
        r.code,
      ]),
    ).toEqual([
      [first.marketId, 'migrated', null],
      [book.marketId, 'skipped', 'already_book'],
      [resolved.marketId, 'skipped', 'market_already_resolved'],
      [second.marketId, 'migrated', null],
      [due.marketId, 'skipped', 'market_closed'],
      [fresh.marketId, 'migrated', null],
      [nobody, 'skipped', 'not_found'],
    ]);
    expect(await snapshot()).toEqual(before);
    await expectMoneyHolds();
    const params = await db.select({ id: markets.id, maker: markets.maker, p: markets.makerParams }).from(markets);

    // The whole batch again: nothing moves, every market says why.
    const again = await migrateMarketsToBook(ids, root.account.id, db);
    expect(again.every((r) => r.status === 'skipped')).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(await db.select({ id: markets.id, maker: markets.maker, p: markets.makerParams }).from(markets)).toEqual(
      params,
    );
    await expectMoneyHolds();
  });

  it('refuses an empty list and more than 500 markets', async () => {
    const root = await admin();
    const empty = await api('POST', '/admin/markets/migrate-to-book', { token: root.token, body: { marketIds: [] } });
    const many = Array.from({ length: 501 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const tooMany = await api('POST', '/admin/markets/migrate-to-book', {
      token: root.token,
      body: { marketIds: many },
    });
    expect([empty.status, tooMany.status]).toEqual([400, 400]);
  });
});
