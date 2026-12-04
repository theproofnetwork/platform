import fc from 'fast-check';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { closePool } from './helpers';
import { opsArb, RESOLVE_BOTH, Sim, VOID_SHORTFALL } from './money-sim';

// Transfers are paused (issue #285); the model sends money between traders as it works when on.
vi.mock('@/lib/transfer-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transfer-limits')>()),
  TRANSFERS_ENABLED: true,
}));

afterAll(async () => {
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

describe('the money model (issue #363)', () => {
  it('F-363-conservation: after every step the balances add up to what was granted, and each step moves what its model says', async () => {
    await fc.assert(
      fc.asyncProperty(opsArb, async (ops) => {
        const sim = await Sim.create();
        await sim.run(ops);
      }),
      { numRuns: RUNS },
    );
  }, 240_000);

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

  it('F-363-void-shortfall: a void after a trader spent a gain is paid by the treasury, and the books still add up', async () => {
    const sim = await Sim.create();
    await sim.run(VOID_SHORTFALL);
    // The treasury paid what could not be taken back, so it holds less than nothing: the one account that may.
    expect(BigInt((await sim.finalState())['bal:treasury'])).toBeLessThan(0n);
  }, 60_000);
});
