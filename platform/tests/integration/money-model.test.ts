import fc from 'fast-check';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { LS_LMSR_TYPE } from '@/lib/ls-lmsr';
import { makerTypes } from '@/server/makers';
import { registerHyperbolicMaker } from '../helpers/hyperbolic-maker';
import { closePool } from './helpers';
import { NO_FEE, opsArb, REDEEM_PAIRS, RESOLVE_BOTH, Sim, VOID_SHORTFALL, type SimConfig } from './money-sim';

// Transfers are paused (issue #285); the model sends money between traders as it works when on.
vi.mock('@/lib/transfer-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transfer-limits')>()),
  TRANSFERS_ENABLED: true,
}));

// A second maker with a price function that is not the LMSR's joins the registry, so every property below also runs
// against it (`tests/helpers/hyperbolic-maker.ts`). It is registered while the file is read, as `SETUPS` is built from it.
const removeHyperbolic = registerHyperbolicMaker();
afterAll(async () => {
  removeHyperbolic();
  await closePool();
});

/**
 * Issue #363, step 1: the money model (`MONEY.md`) holds for any sequence of what people do. Random sequences of
 * buying, selling, resolving YES and NO, voiding, sending money, bans and new markets run against the real database;
 * after every step the sum of all balances is what was granted, the ledger agrees, each step moved exactly what its
 * model says and a refused one moved nothing (`money-sim.ts`).
 *
 * Few runs, so that the file stays fast; run `MONEY_RUNS=200 npx vitest run tests/integration/money-model.test.ts`
 * to look further.
 */
const RUNS = Number(process.env.MONEY_RUNS ?? 12);

/**
 * Issue #408: every property holds for every market maker there is, with no fee, with a fee of 1%, and with a fee of
 * 1% of which half of what is left after the creator's loss goes to the creator, and at the largest fee, 5%. A maker
 * added later is in `makerTypes()` and so in all of them; so is the hyperbolic maker the tests add, with a price
 * function that is not the LMSR's.
 */
const CONFIGS: { name: string; config: Omit<SimConfig, 'maker'> }[] = [
  { name: 'no fee', config: NO_FEE },
  { name: 'a 1% fee, no share', config: { feeBps: 100, shareBps: 0 } },
  { name: 'a 1% fee, 50% share', config: { feeBps: 100, shareBps: 5000 } },
  { name: 'a 5% fee, 50% share', config: { feeBps: 500, shareBps: 5000 } },
];
const SETUPS = makerTypes().flatMap((maker) => CONFIGS.map((c) => ({ ...c, maker, config: { ...c.config, maker } })));

describe('the money model (issue #363)', () => {
  it('F-363-conservation: after every step the balances add up to what was granted, and each step moves what its model says', async () => {
    let redeems = 0;
    await fc.assert(
      fc.asyncProperty(opsArb, async (ops) => {
        const sim = await Sim.create();
        await sim.run(ops);
        redeems += sim.log.filter((line) => line.includes(' redeemed ')).length;
      }),
      { numRuns: RUNS },
    );
    // The sequences do close pairs (#218): the property above holds with redeems in them, not without.
    expect(redeems).toBeGreaterThan(0);
  }, 240_000);

  // Fewer runs each, as there are several: the files together take as long as they did with one.
  for (const { name, maker, config } of SETUPS) {
    it(`F-408-conservation: ${maker}, ${name}: the same, and the fee moves from the trader to the pot and from the pot to the creator and the treasury, or back at a void`, async () => {
      await fc.assert(
        fc.asyncProperty(opsArb, async (ops) => {
          const sim = await Sim.create(config);
          await sim.run(ops);
        }),
        { numRuns: Math.max(4, Math.floor(RUNS / 3)) },
      );
    }, 240_000);
  }

  it('F-363-determinism: the same sequence on a fresh database ends with the same balances, positions and refusals', async () => {
    await fc.assert(
      fc.asyncProperty(opsArb, async (ops) => {
        const first = await Sim.create();
        await first.run(ops, false);
        // Read before the second run, which empties the database it ran on.
        const firstState = await first.finalState();
        const second = await Sim.create();
        await second.run(ops, false);
        expect(second.log).toEqual(first.log);
        expect(await second.finalState()).toEqual(firstState);
      }),
      { numRuns: Math.max(4, Math.floor(RUNS / 2)) },
    );
  }, 240_000);
  it('F-363-resolve: each winning share pays 1, a loser nothing, the rest goes to the creator, and a market that ended takes nothing more', async () => {
    const sim = await Sim.create();
    await sim.run(RESOLVE_BOTH);
    // The log shows the second resolution of a market as refused: it changed nothing.
    expect(sim.log.filter((line) => line.endsWith('-> true'))).toHaveLength(2);
  }, 60_000);

  for (const { name, config } of SETUPS.filter((s) => s.config.feeBps > 0)) {
    it(`F-408-scenarios: ${config.maker}, ${name}: markets that resolve, close pairs, are voided, and a void with a shortfall`, async () => {
      const resolved = await Sim.create(config);
      await resolved.run(RESOLVE_BOTH);
      expect(resolved.log.filter((line) => line.endsWith('-> true'))).toHaveLength(2);
      const redeemed = await Sim.create(config);
      await redeemed.run(REDEEM_PAIRS);
      expect(redeemed.log.filter((line) => line.includes(' redeemed '))).toHaveLength(
        config.maker === LS_LMSR_TYPE ? 0 : 4,
      );
      const short = await Sim.create(config);
      await short.run(VOID_SHORTFALL);
      // The void gave every fee back, and the treasury paid what the gain that was spent could not.
      expect(BigInt((await short.finalState())['bal:treasury'])).toBeLessThan(0n);
    }, 120_000);
  }

  it('F-218-sim: pairs redeemed in a market that is then voided, and in one that resolves, move what their model says', async () => {
    const sim = await Sim.create();
    await sim.run(REDEEM_PAIRS);
    // Four buys closed pairs, and the voided market had redeems in it.
    expect(sim.log.filter((line) => line.includes(' redeemed '))).toHaveLength(4);
    expect(sim.log.at(-2)).toMatch(/^void m0/);
    expect(sim.log.at(-1)).toMatch(/^resolve m1 no -> true$/);
  }, 60_000);

  it('F-363-void-shortfall: a void after a trader spent a gain is paid by the treasury, and the books still add up', async () => {
    const sim = await Sim.create();
    await sim.run(VOID_SHORTFALL);
    // The treasury paid what could not be taken back, so it holds less than nothing: the one account that may.
    expect(BigInt((await sim.finalState())['bal:treasury'])).toBeLessThan(0n);
  }, 60_000);
});
