import { eq, sql } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ledgerEntries, orders, outcomes, positions, settings } from '@/db/schema';
import { trade } from '@/server/engine';
import type { MarketQueueClient } from '@/server/market-queue';
import { LocalQueue } from '@/server/market-queue';
import {
  createMarketRunner,
  forgetRunnerReads,
  inlineRunner,
  isolatedRunner,
  ordersInLastMinute,
  setMarketQueue,
  type MarketRunner,
} from '@/server/market-runner';
import { checkMoney } from '@/server/money-check';
import { getRunnerAutoThreshold, getRunnerOverrides } from '@/server/runner-settings';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';
import { NO_FEE, opsArb, Sim } from './money-sim';

// Transfers are paused (issue #285); `money-sim` sends money between traders as it works when on.
vi.mock('@/lib/transfer-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transfer-limits')>()),
  TRANSFERS_ENABLED: true,
}));

/**
 * Every order of this file goes through `swap.runner` when it is set: the engine's `trade` is wrapped the way the order
 * handler wraps it (`runForMarket`), so that the money model's simulation (`money-sim.ts`), which calls `trade`
 * itself, can run through the runner of the test's choice.
 */
const swap = vi.hoisted(() => ({ runner: null as MarketRunner | null }));
vi.mock('@/server/engine', async (importOriginal) => {
  const engine = await importOriginal<typeof import('@/server/engine')>();
  const trade = ((...args: Parameters<typeof engine.trade>) =>
    swap.runner ? swap.runner.run(args[1], engine.trade, ...args) : engine.trade(...args)) as typeof engine.trade;
  return { ...engine, trade };
});

/**
 * Issue #363, step 2: the isolated market runner, ready and off. What an operator can change (the settings, with no
 * deploy), that nothing changes while it is off, that the queue puts the writers of one market in a line and nothing
 * more, and above all that no failure of the queue, and no choice of runner, can change a balance: the database lock
 * is what settles the money, and these tests check the money model after each of them.
 */

const FIVE = 5_000_000n;
const MAX = 10n ** 15n;

beforeEach(async () => {
  await resetDatabase();
  forgetRunnerReads();
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
  setMarketQueue(null);
  swap.runner = null;
  vi.restoreAllMocks();
});

afterAll(closePool);

const admin = () => personWithToken('root', ['read', 'trade', 'admin']);
const patch = (token: string, body: unknown) => api('PATCH', '/admin/settings', { token, body });

/** A queue that lets the local one decide, and counts: how many asked, how many held a turn, the most at once. */
function counting(local: MarketQueueClient = new LocalQueue()) {
  const seen = { acquires: 0, releases: 0, held: 0, mostHeld: 0 };
  const queue: MarketQueueClient = {
    async acquire(marketId, maxWaitMs, leaseMs) {
      seen.acquires++;
      const ticket = await local.acquire(marketId, maxWaitMs, leaseMs);
      if (ticket) seen.mostHeld = Math.max(seen.mostHeld, ++seen.held);
      return ticket;
    },
    async release(marketId, ticket) {
      seen.releases++;
      seen.held--;
      await local.release(marketId, ticket);
    },
  };
  return { queue, seen };
}

/** A market, and `n` traders with a key each. */
async function marketWithTraders(n: number) {
  const creator = await makeTrader('creator');
  const market = await makeMarket(creator.id, 'busy');
  const people = [];
  for (let i = 0; i < n; i++) people.push(await personWithToken(`trader${i}`));
  return { market, people, id: market.marketId as string };
}

const place = (token: string, marketId: string, outcome: 'yes' | 'no' = 'yes', shares = '2000000') =>
  api('POST', `/markets/${marketId}/orders`, {
    token,
    body: { outcome, sharesMicro: shares, maxCostMicro: FIVE.toString() },
  });

/** What no choice of runner may change: the books add up, and the ledger is the balances. */
async function expectMoneyHolds(granted?: bigint) {
  const report = await checkMoney(db);
  expect(report.problems).toEqual([]);
  expect(report.differenceMicro).toBe(0n);
  if (granted !== undefined) expect(await totalBalance()).toBe(granted);
}

describe('the settings of the isolated runner (issue #363)', () => {
  it('F-363-runner-settings: set, read back, merged by market, and a market taken off with null', async () => {
    const root = await admin();
    const [m1, m2, m3] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    const first = await patch(root.token, {
      marketRunnerAutoOrdersPerMinute: 120,
      marketRunnerOverrides: { [m1]: 'isolated', [m2]: 'inline' },
    });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      marketRunnerAutoOrdersPerMinute: 120,
      marketRunnerOverrides: { [m1]: 'isolated', [m2]: 'inline' },
      updatedBy: root.account.handle,
    });
    expect(await getRunnerAutoThreshold()).toBe(120);
    // The ones named are set, the others stay, null takes one off; the threshold, not given, stays.
    const second = await patch(root.token, { marketRunnerOverrides: { [m1]: null, [m3]: 'isolated' } });
    expect(second.body).toMatchObject({
      marketRunnerAutoOrdersPerMinute: 120,
      marketRunnerOverrides: { [m2]: 'inline', [m3]: 'isolated' },
    });
    expect(await getRunnerOverrides()).toEqual({ [m2]: 'inline', [m3]: 'isolated' });
    expect((await api('GET', '/admin/settings', { token: root.token })).body).toEqual(second.body);
    // 0 is never, and is a value like another.
    expect((await patch(root.token, { marketRunnerAutoOrdersPerMinute: 0 })).body.marketRunnerAutoOrdersPerMinute).toBe(
      0,
    );
    // One row a key: the threshold and the overrides.
    expect((await db.select().from(settings)).map((r) => r.key).sort()).toEqual([
      'market_runner_auto_orders_per_minute',
      'market_runner_overrides',
    ]);
  });

  it('F-363-runner-settings-validation: whole numbers in range, market ids and the two words; a refusal changes nothing', async () => {
    const root = await admin();
    const id = crypto.randomUUID();
    expect((await patch(root.token, { marketRunnerOverrides: { [id]: 'isolated' } })).status).toBe(200);
    for (const bad of [-1, 100_001, 1.5, '10', null, true, [1], {}]) {
      const res = await patch(root.token, { marketRunnerAutoOrdersPerMinute: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    for (const bad of [{ 'not-an-id': 'isolated' }, { [id]: 'both' }, { [id]: 1 }, [id], 'isolated', null]) {
      const res = await patch(root.token, { marketRunnerOverrides: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    // The mode belongs to the Worker's configuration: not a setting, so a request that names it is refused.
    expect((await patch(root.token, { marketRunnerMode: 'isolated' })).status).toBe(400);
    // More than the most markets: refused whole, and the stored ones stay.
    const many = Object.fromEntries(Array.from({ length: 201 }, () => [crypto.randomUUID(), 'isolated']));
    expect((await patch(root.token, { marketRunnerOverrides: many })).status).toBe(400);
    expect((await patch(root.token, { marketRunnerOverrides: { ...many, [id]: null } })).status).toBe(400);
    expect((await api('GET', '/admin/settings', { token: root.token })).body.marketRunnerOverrides).toEqual({
      [id]: 'isolated',
    });
    // Empty changes nothing, and a regular trader may not.
    expect((await patch(root.token, { marketRunnerOverrides: {} })).status).toBe(200);
    const trader = await personWithToken('alice');
    expect((await patch(trader.token, { marketRunnerAutoOrdersPerMinute: 5 })).status).toBe(403);
  });

  it('F-363-runner-settings-mode: the Worker’s mode is shown, read only, and a word nobody knows shows as inline', async () => {
    const root = await admin();
    const mode = async () => (await api('GET', '/admin/settings', { token: root.token })).body.marketRunnerMode;
    expect(await mode()).toBe('inline');
    vi.stubEnv('MARKET_RUNNER', 'auto');
    expect(await mode()).toBe('auto');
    vi.stubEnv('MARKET_RUNNER', 'isolatd');
    expect(await mode()).toBe('inline');
  });

  it('F-363-runner-settings-bad-rows: a row written by hand that is no valid value counts as the default, never an error', async () => {
    await db.insert(settings).values([
      { key: 'market_runner_auto_orders_per_minute', value: 'many' },
      { key: 'market_runner_overrides', value: { x: 'isolated', [crypto.randomUUID()]: 'sideways', 7: 'inline' } },
    ]);
    expect(await getRunnerAutoThreshold()).toBe(0);
    expect(await getRunnerOverrides()).toEqual({});
    await db.update(settings).set({ value: 'junk' }).where(eq(settings.key, 'market_runner_overrides'));
    expect(await getRunnerOverrides()).toEqual({});
  });
});

describe('off, and on (issue #363)', () => {
  it('F-363-runner-off: by default an order does not touch the queue, nor does it in auto with the threshold at 0', async () => {
    const { people, id } = await marketWithTraders(2);
    const { queue, seen } = counting();
    setMarketQueue(queue);
    expect((await place(people[0].token, id)).status).toBe(201);
    // The Worker's mode is unset: inline, and the binding is not even asked.
    vi.stubEnv('MARKET_RUNNER', 'auto');
    expect((await place(people[1].token, id)).status).toBe(201);
    expect(seen.acquires).toBe(0);
    expect((await db.select().from(orders)).length).toBe(2);
  });

  it('F-363-runner-on: in mode isolated the orders of one market take turns, each is filled once, and the money adds up', async () => {
    const { people, id } = await marketWithTraders(3);
    const granted = await totalBalance();
    const { queue, seen } = counting();
    setMarketQueue(queue);
    vi.stubEnv('MARKET_RUNNER', 'isolated');
    const results = await Promise.all(
      Array.from({ length: 9 }, (_, i) => place(people[i % 3].token, id, i % 3 === 0 ? 'no' : 'yes')),
    );
    expect(results.map((r) => r.status)).toEqual(Array(9).fill(201));
    // Every one asked for a turn and gave it back, and never two held it at once.
    expect(seen).toMatchObject({ acquires: 9, mostHeld: 1 });
    await vi.waitFor(() => expect(seen.releases).toBe(9));
    expect((await db.select().from(orders)).length).toBe(9);
    await expectMoneyHolds(granted);
  });

  it('F-363-runner-choice: a market’s own choice wins over the mode and the threshold, both ways, and applies at once', async () => {
    const root = await admin();
    const { people, id } = await marketWithTraders(1);
    const { queue, seen } = counting();
    setMarketQueue(queue);
    // auto, threshold 0: a market that an admin chose isolated goes through the queue.
    vi.stubEnv('MARKET_RUNNER', 'auto');
    await patch(root.token, { marketRunnerOverrides: { [id]: 'isolated' } });
    expect((await place(people[0].token, id)).status).toBe(201);
    expect(seen.acquires).toBe(1);
    // Mode isolated: one chosen inline does not.
    vi.stubEnv('MARKET_RUNNER', 'isolated');
    await patch(root.token, { marketRunnerOverrides: { [id]: 'inline' } });
    expect((await place(people[0].token, id)).status).toBe(201);
    expect(seen.acquires).toBe(1);
    // Taken off, the mode decides.
    await patch(root.token, { marketRunnerOverrides: { [id]: null } });
    expect((await place(people[0].token, id)).status).toBe(201);
    expect(seen.acquires).toBe(2);
    // Mode inline is the off switch: the market's choice does nothing.
    vi.stubEnv('MARKET_RUNNER', 'inline');
    await patch(root.token, { marketRunnerOverrides: { [id]: 'isolated' } });
    expect((await place(people[0].token, id)).status).toBe(201);
    expect(seen.acquires).toBe(2);
  });

  it('F-363-runner-auto: a market goes through the queue when its orders in the last minute are above the threshold', async () => {
    const root = await admin();
    const { people, id } = await marketWithTraders(1);
    const { queue, seen } = counting();
    setMarketQueue(queue);
    vi.stubEnv('MARKET_RUNNER', 'auto');
    await patch(root.token, { marketRunnerAutoOrdersPerMinute: 3 });
    for (let i = 0; i < 3; i++) expect((await place(people[0].token, id)).status).toBe(201);
    // Three orders in the last minute: not above 3, still inline.
    expect(await ordersInLastMinute(id)).toBe(3);
    forgetRunnerReads();
    expect((await place(people[0].token, id)).status).toBe(201);
    expect(seen.acquires).toBe(0);
    // Now there are four, so the next one is queued. Another market's orders do not count.
    forgetRunnerReads();
    expect((await place(people[0].token, id)).status).toBe(201);
    expect(seen.acquires).toBe(1);
    const other = await makeMarket((await makeTrader('creator2')).id, 'quiet');
    expect(await ordersInLastMinute(other.marketId)).toBe(0);
    // An old order is not in the last minute.
    await db.execute(sql`update orders set created_at = now() - interval '2 minutes'`);
    expect(await ordersInLastMinute(id)).toBe(0);
  });
});

describe('a failure of the queue never changes a balance (issue #363)', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  /** `n` traders each buy at once on one market, through `runner`; returns what was granted. */
  async function ordersThrough(runner: MarketRunner, n: number) {
    const creator = await makeTrader('creator');
    const market = await makeMarket(creator.id, 'busy');
    const traders = [];
    for (let i = 0; i < n; i++) traders.push(await makeTrader(`t${i}`));
    const granted = await totalBalance();
    const fills = await Promise.all(
      traders.map((t, i) =>
        runner.run(
          market.marketId,
          trade,
          t.id,
          market.marketId,
          i % 2 ? market.no : market.yes,
          3_000_000n,
          MAX,
          null,
          db,
          null,
        ),
      ),
    );
    return { market, traders, fills, granted };
  }

  const failing: [string, MarketQueueClient][] = [
    [
      'it throws',
      { acquire: async () => Promise.reject(new Error('Durable Object overloaded')), release: async () => {} },
    ],
    ['it has no turn to give', { acquire: async () => null, release: async () => {} }],
    [
      'it grants and then cannot take the turn back',
      { acquire: async () => 'ticket', release: async () => Promise.reject(new Error('gone')) },
    ],
  ];

  for (const [name, queue] of failing) {
    it(`F-363-runner-fallback-money: when ${name}, each order is filled once and the money model holds`, async () => {
      quiet();
      const runner = isolatedRunner(queue, undefined, { onFallback: () => {} });
      const { market, traders, fills, granted } = await ordersThrough(runner, 6);
      expect(fills).toHaveLength(6);
      expect((await db.select().from(orders)).length).toBe(6);
      // The ledger and the share counts are what the six fills say, once each.
      const [ledger] = await db
        .select({ total: sql<string>`coalesce(sum(${ledgerEntries.deltaMicro}), 0)` })
        .from(ledgerEntries);
      expect(BigInt(ledger.total)).toBe(granted);
      const shares = await db.select().from(outcomes).where(eq(outcomes.marketId, market.marketId));
      expect(shares.map((o) => o.sharesMicro).sort()).toEqual([9_000_000n, 9_000_000n]);
      expect((await db.select().from(positions)).filter((p) => p.sharesMicro > 0n).length).toBe(traders.length);
      await expectMoneyHolds(granted);
    });
  }

  it('F-363-runner-error-passes: an engine error comes out as it is, changes nothing, and the turn is given back', async () => {
    const poor = await makeTrader('poor', 1_000n);
    const creator = await makeTrader('creator');
    const market = await makeMarket(creator.id, 'busy');
    const granted = await totalBalance();
    const { queue, seen } = counting();
    const runner = isolatedRunner(queue);
    await expect(
      runner.run(market.marketId, trade, poor.id, market.marketId, market.yes, 50_000_000n, MAX, null, db, null),
    ).rejects.toMatchObject({ code: 'insufficient_balance' });
    await vi.waitFor(() => expect(seen).toMatchObject({ acquires: 1, releases: 1, held: 0 }));
    expect(await db.select().from(orders)).toEqual([]);
    await expectMoneyHolds(granted);
    // The next order finds the turn free.
    expect(
      (
        await runner.run(
          market.marketId,
          trade,
          creator.id,
          market.marketId,
          market.yes,
          1_000_000n,
          MAX,
          null,
          db,
          null,
        )
      ).replayed,
    ).toBe(false);
  });
});

describe('the same orders give the same balances, inline or in the queue (issue #363)', () => {
  /** The runner a Worker with the mode `isolated` would use, the queue in this process. */
  const serial = () => {
    const queue = new LocalQueue();
    return createMarketRunner({
      mode: () => 'isolated',
      settings: async () => ({ threshold: 0, overrides: {} }),
      ordersPerMinute: async () => 0,
      queue: () => queue,
    });
  };

  it('F-363-runner-property-same: the money model’s random sequences end in the same balances, positions and refusals through the queue as inline', async () => {
    let queuedOrders = 0;
    await fc.assert(
      fc.asyncProperty(opsArb, async (ops) => {
        swap.runner = inlineRunner;
        const inline = await Sim.create(NO_FEE);
        await inline.run(ops, false);
        const inlineState = await inline.finalState();
        const inlineLog = [...inline.log];
        const runner = serial();
        swap.runner = runner;
        const queued = await Sim.create(NO_FEE);
        // With its checks on: after every step the model holds, through the queue.
        await queued.run(ops, true);
        expect(queued.log).toEqual(inlineLog);
        expect(await queued.finalState()).toEqual(inlineState);
        queuedOrders += runner.stats.isolated;
      }),
      { numRuns: Number(process.env.MONEY_RUNS ?? 8) },
    );
    // The sequences did go through the queue: the property holds with it, not without it.
    expect(queuedOrders).toBeGreaterThan(0);
  }, 240_000);

  it('F-363-runner-property-serial: orders sent at once through the queue end as the same orders sent one after the other, in the order they asked', async () => {
    const orderArb = fc.record({
      who: fc.nat({ max: 3 }),
      side: fc.constantFrom('yes', 'no'),
      shares: fc.integer({ min: 1_000, max: 40_000_000 }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(orderArb, { minLength: 2, maxLength: 10 }), async (list) => {
        /** Fresh books, the same four traders and one market. */
        async function setup() {
          await resetDatabase();
          const creator = await makeTrader('creator');
          const market = await makeMarket(creator.id, 'busy');
          const traders = [];
          for (let i = 0; i < 4; i++) traders.push(await makeTrader(`t${i}`));
          return { market, traders };
        }
        const run = async (via: MarketRunner, together: boolean) => {
          const { market, traders } = await setup();
          // Every order is a buy, of either side: what each costs depends on the orders before it, which is the point.
          const args = (o: (typeof list)[number]) =>
            [
              traders[o.who].id,
              market.marketId,
              o.side === 'yes' ? market.yes : market.no,
              BigInt(o.shares),
              MAX,
              null,
              db,
              null,
            ] as const;
          let fills;
          if (together) fills = await Promise.all(list.map((o) => via.run(market.marketId, trade, ...args(o))));
          else {
            fills = [];
            for (const o of list) fills.push(await via.run(market.marketId, trade, ...args(o)));
          }
          const summary = fills.map((f) => [
            f.costMicro,
            f.sharesMicro,
            f.balanceAfterMicro,
            f.positionAfterMicro,
            f.priceAfter,
          ]);
          const balances = (
            await db.execute(
              sql`select handle, balance_micro::text as b from accounts where handle in ('creator', 't0', 't1', 't2', 't3') order by handle`,
            )
          ).rows;
          await expectMoneyHolds();
          return { summary, balances };
        };
        const sequential = await run(inlineRunner, false);
        const runner = serial();
        const queued = await run(runner, true);
        expect(runner.stats).toEqual({ inline: 0, isolated: list.length, fellBack: 0 });
        expect(queued.summary).toEqual(sequential.summary);
        expect(queued.balances).toEqual(sequential.balances);
      }),
      { numRuns: Number(process.env.MONEY_RUNS ?? 6) },
    );
  }, 240_000);
});
