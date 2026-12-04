import { spawnSync } from 'node:child_process';
import { and, eq, gt, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { accounts, markets, orders, outcomes, positions } from '@/db/schema';
import { credit } from '@/server/ledger';
import { checkMoney, formatMoneyReport } from '@/server/money-check';
import { closePool, db } from './helpers';
import { Sim, VOID_SHORTFALL, type Op } from './money-sim';

// Transfers are paused (issue #285); the seeded database holds some, as they work when on.
vi.mock('@/lib/transfer-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transfer-limits')>()),
  TRANSFERS_ENABLED: true,
}));

afterAll(async () => {
  await closePool();
});

/**
 * Issue #363, step 1: `npm run money:check` sums the ledger, compares it with what the accounts hold and says what
 * differs (`server/money-check.ts`, `scripts/money-check.ts`). It passes on a database that went through trades, both
 * kinds of resolution, a void the treasury had to pay for and transfers, and finds each kind of tampering below.
 */

let sim: Sim;

/** A database with all of that in it: market 0 voided, market 1 resolved NO, market 2 open, with holders. */
beforeEach(async () => {
  sim = await Sim.create();
  await sim.run(VOID_SHORTFALL, false);
  await sim.run(
    [
      { kind: 'buy', who: 0, market: 1, side: 'yes', shares: 30_000_000 },
      { kind: 'buy', who: 2, market: 1, side: 'no', shares: 20_000_000 },
      { kind: 'resolve', market: 1, verdict: 'no' },
      { kind: 'buy', who: 0, market: 2, side: 'yes', shares: 12_000_000 },
      { kind: 'buy', who: 1, market: 2, side: 'no', shares: 7_000_000 },
      { kind: 'sell', pick: 0, percent: 50 },
      { kind: 'transfer', from: 2, to: 0, amount: 10_000 },
    ],
    false,
  );
}, 60_000);

const traderId = (i: number) => sim.traders[i].id;
const marketRow = async (index: number) =>
  (await db.select().from(markets).where(eq(markets.id, sim.markets[index].id)))[0];
const makerOf = async (index: number) => (await marketRow(index)).makerAccountId;

/** A pair of ledger rows that move `amount` from one account to another, as an adjustment: the totals stay equal. */
async function adjust(from: string, to: string, amount: bigint) {
  await db.transaction(async (tx) => {
    await credit(tx, from, -amount, 'adjustment');
    await credit(tx, to, amount, 'adjustment');
  });
}

describe('money:check (issue #363)', () => {
  it('F-363-check-ok: finds nothing wrong in a database that went through every kind of movement', async () => {
    const report = await checkMoney(db);
    expect(report.problems).toEqual([]);
    expect(report.differenceMicro).toBe(0n);
    // Sources are the grants, nothing has left, and the stores add up to what entered.
    expect(report.sourcesMicro).toBe(sim.granted);
    expect(report.sinksMicro).toBe(0n);
    expect(report.storesMicro).toBe(sim.granted);
    expect(report.ledgerMicro).toBe(sim.granted);
    const store = (name: string) => report.stores.find((s) => s.name === name)!;
    expect(store('makers_closed').balanceMicro).toBe(0n);
    expect(store('makers_closed').accounts).toBe(2);
    expect(store('makers_open').accounts).toBe(1);
    // The treasury paid the void's shortfall: it is the one account below zero.
    expect(store('treasury').balanceMicro).toBeLessThan(0n);
    expect(formatMoneyReport(report)).toContain('money check: ok');
  });

  it('F-363-check-balance: a balance changed without its ledger rows shows as a difference', async () => {
    await db
      .update(accounts)
      .set({ balanceMicro: sql`${accounts.balanceMicro} + 1` })
      .where(eq(accounts.id, traderId(0)));
    const report = await checkMoney(db);
    expect(report.differenceMicro).toBe(1n);
    expect(report.problems.join('\n')).toContain('a difference of 1 micro-units');
    expect(report.problems.join('\n')).toContain('not the sum of their ledger rows');
  });

  it('F-363-check-minted: money made by a ledger row with no other half shows as a difference and an unpaired row', async () => {
    await db.transaction((tx) => credit(tx, traderId(1), 5n, 'trade', { marketId: sim.markets[2].id }));
    const report = await checkMoney(db);
    expect(report.differenceMicro).toBe(5n);
    expect(report.problems.join('\n')).toContain('do not add up to zero');
  });

  it('F-363-check-pool: a market maker short of what its market is worth shows, though the totals still agree', async () => {
    // A paired adjustment: every sum stays equal, only the open market's pool is lighter than C(q).
    await adjust(await makerOf(2), traderId(3), 1_000_000n);
    const report = await checkMoney(db);
    expect(report.differenceMicro).toBe(0n);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]).toContain(`market ${(await marketRow(2)).slug}: its maker holds`);
  });

  it('F-363-check-closed: money left in the maker of a market that ended shows', async () => {
    await adjust(traderId(3), await makerOf(1), 5n);
    const report = await checkMoney(db);
    expect(report.problems.join('\n')).toContain(
      `market ${(await marketRow(1)).slug}: is resolved but its maker still holds 5`,
    );
  });

  it('F-363-check-overdrawn: a trader below zero shows, the treasury may be', async () => {
    const [{ balanceMicro }] = await db
      .select()
      .from(accounts)
      .where(eq(accounts.id, traderId(3)));
    await adjust(traderId(3), traderId(0), balanceMicro + 1n);
    const report = await checkMoney(db);
    expect(report.problems.join('\n')).toContain('accounts below zero: t3');
  });

  it('F-363-check-positions: shares held that the market does not account for show', async () => {
    const [held] = await db
      .select({ accountId: positions.accountId, outcomeId: positions.outcomeId })
      .from(positions)
      .innerJoin(outcomes, eq(outcomes.id, positions.outcomeId))
      .where(and(eq(outcomes.marketId, sim.markets[2].id), gt(positions.sharesMicro, 0n)))
      .limit(1);
    await db
      .update(positions)
      .set({ sharesMicro: sql`${positions.sharesMicro} + 1` })
      .where(and(eq(positions.accountId, held.accountId), eq(positions.outcomeId, held.outcomeId)));
    const report = await checkMoney(db);
    expect(report.problems.join('\n')).toContain('positions on outcome');
  });

  describe('the fee pot (issue #408)', () => {
    /** Fees paid in two open markets, one of them resolved, one voided, one open with a pot: the books are whole. */
    const FEES: Op[] = [
      { kind: 'buy', who: 0, market: 1, side: 'yes', shares: 30_000_000 },
      { kind: 'buy', who: 2, market: 1, side: 'no', shares: 20_000_000 },
      { kind: 'resolve', market: 1, verdict: 'no' },
      { kind: 'buy', who: 0, market: 2, side: 'yes', shares: 12_000_000 },
      { kind: 'buy', who: 1, market: 2, side: 'no', shares: 7_000_000 },
      { kind: 'sell', pick: 0, percent: 50 },
    ];
    let fees: Sim;
    beforeEach(async () => {
      fees = await Sim.create({ feeBps: 200, shareBps: 5000 });
      await fees.run(FEES, false);
    }, 60_000);
    const openPot = async () => (await db.select().from(markets).where(eq(markets.id, fees.markets[2].id)))[0];

    it('F-408-check-fees-ok: pots in the maker, paid out at the end, add up', async () => {
      const report = await checkMoney(db);
      expect(report.problems).toEqual([]);
      expect(report.differenceMicro).toBe(0n);
      expect((await openPot()).feePotMicro).toBeGreaterThan(0n);
      expect(report.storesMicro).toBe(fees.granted);
    });

    it('F-408-check-fees-pot: a pot that is not the fees its orders paid shows', async () => {
      await db
        .update(markets)
        .set({ feePotMicro: sql`${markets.feePotMicro} + 1` })
        .where(eq(markets.id, fees.markets[2].id));
      const report = await checkMoney(db);
      expect(report.problems.join('\n')).toContain('its fee pot is');
    });

    it('F-408-check-fees-order: an order whose fee its ledger rows did not take shows', async () => {
      await db
        .update(orders)
        .set({ feeMicro: sql`${orders.feeMicro} + 1` })
        .where(eq(orders.id, (await db.select().from(orders).where(eq(orders.marketId, fees.markets[2].id)))[0].id));
      const report = await checkMoney(db);
      expect(report.problems.join('\n')).toContain('with a fee that is not what their fee ledger rows took');
    });

    it('F-408-check-fees-held: the pot is in the maker and apart from its pool: money taken out of it leaves the pool short', async () => {
      const open = await openPot();
      await adjust(open.makerAccountId, fees.traders[3].id, open.feePotMicro);
      const report = await checkMoney(db);
      expect(report.differenceMicro).toBe(0n);
      expect(report.problems.join('\n')).toContain(`market ${open.slug}: its maker holds`);
    });

    it('F-408-check-fees-closed: a pot left in a market that ended shows', async () => {
      await db.update(markets).set({ feePotMicro: 3n }).where(eq(markets.id, fees.markets[1].id));
      const report = await checkMoney(db);
      expect(report.problems.join('\n')).toContain('is resolved but its fee pot still holds 3');
    });

    it('F-408-check-fees-maker: a market whose maker type this server does not have shows, and is not priced', async () => {
      await db.update(markets).set({ maker: 'ghost' }).where(eq(markets.id, fees.markets[2].id));
      const report = await checkMoney(db);
      expect(report.problems.join('\n')).toContain('"ghost" is not one this server has');
    });
  });

  describe('the script', () => {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ['--import', 'tsx', 'scripts/money-check.ts', ...args], {
        cwd: process.cwd(),
        env: { ...process.env },
        encoding: 'utf8',
      });

    it('F-363-check-script: exits 0 and prints the sums when the books agree, 1 and the problem when they do not', async () => {
      const ok = run();
      expect(ok.stderr).toBe('');
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('money check: ok');
      expect(ok.stdout).toContain(`${sim.granted}`);

      const json = JSON.parse(run('--json').stdout);
      expect(json.differenceMicro).toBe('0');
      expect(json.problems).toEqual([]);

      await db
        .update(accounts)
        .set({ balanceMicro: sql`${accounts.balanceMicro} - 7` })
        .where(eq(accounts.id, traderId(0)));
      const bad = run();
      expect(bad.status).toBe(1);
      expect(bad.stdout).toContain('difference');
      expect(bad.stdout).toContain('-7');
      expect(bad.stdout).toContain('problem(s)');
    }, 60_000);
  });
});
