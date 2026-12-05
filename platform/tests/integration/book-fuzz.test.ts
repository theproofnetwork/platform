import fc from 'fast-check';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { accounts, markets } from '@/db/schema';
import { makerTypes } from '@/server/makers';
import { registerHyperbolicMaker } from '../helpers/hyperbolic-maker';
import { closePool, db } from './helpers';
import { commandArbitraries } from './fuzz/commands';
import { fadeCommands } from './fuzz/limit-orders';
import { PauseEv, ResolveEv, TradeEv, VoidEv } from './fuzz/events';
import { loadFeatures, type Loaded } from './fuzz/features';
import { NO_LIMIT } from './fuzz/model';
import { step, Violation } from './fuzz/run';
import { World, type RunConfig } from './fuzz/world';

// Transfers are paused (#285) and not part of a book market: the fuzz does not send money between traders.
vi.mock('@/lib/transfer-limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transfer-limits')>()),
  TRANSFERS_ENABLED: true,
}));

// A second maker with a price function that is not the LMSR's joins the registry (as in `money-model.test.ts`), so that
// the fuzz also runs on a market whose price nobody can check against the LMSR, here and on a `main` that has only one.
// The book (#219) is in `makerTypes()` as soon as it is registered, and is then fuzzed with no change to this file.
const removeHyperbolic = registerHyperbolicMaker();
afterAll(async () => {
  removeHyperbolic();
  await closePool();
});

/**
 * The money of the whole book market, fuzzed (#219, `MONEY.md`). The pieces of the market are tested one by one, each
 * in its own file: the maker, limit orders, the fee, the redeem of a pair. Nothing else runs them together, and money is
 * what must never break. Here fast-check draws random sequences of what people and admins do, against several markets
 * with different makers, fees and shares, and after every step the database is held against a model written here
 * (`model.ts`) and against the rules of `MONEY.md` that need no model (`world.ts`). See `platform/AGENTS.md`, "The money
 * fuzz", for what it covers, how to run it for long and how a new operation joins.
 *
 * - `npm run fuzz:book -- --seed=<n> --runs=<n>` runs it for as long as you like, on one seed.
 * - Without a seed, a short run (the CI one): a list of fixed seeds, so that the same sequences run every time, and a few
 *   runs on a seed drawn now. The seed is printed, and so is the shrunk list of commands when a run fails; give both
 *   to `npm run fuzz:book` to run them again.
 */

const env = (name: string): number | undefined => {
  const raw = process.env[name]?.trim();
  return raw ? Number(raw) : undefined;
};

/** The seeds that run on every CI run, and what each runs: sequences that never change. */
const FIXED_SEEDS = [219, 4_242, 31_337, 8_008, 65_537, 410_249_517];
const RUNS_PER_FIXED_SEED = env('FUZZ_FIXED_RUNS') ?? 12;
/** The runs on a seed drawn now. */
const RANDOM_RUNS = env('FUZZ_RANDOM_RUNS') ?? 10;
const MAX_COMMANDS = env('FUZZ_COMMANDS') ?? 24;
/** Without a length asked for, the sequences are short (the CI run); with one, up to that long. */
const SIZE = env('FUZZ_COMMANDS') === undefined ? 'small' : 'max';

let features: Loaded;
beforeAll(async () => {
  features = await loadFeatures();
});

/** What every run covered, added up: printed at the end and held to a floor so that the fuzz cannot go quiet. */
const totals = new Map<string, number>();
const times = new Map<string, number>();

const configs = (types: string[]): fc.Arbitrary<RunConfig> =>
  fc.record({
    feeBps: fc.constantFrom(0, 0, 1, 25, 100, 500),
    shareBps: fc.constantFrom(0, 0, 2500, 5000),
    makers: fc.array(fc.constantFrom(...types), { minLength: 3, maxLength: 4 }),
  });

/** The end of every run: each market still open ends, some resolved and one voided, and everything is checked once more. */
async function finish(w: World): Promise<void> {
  await w.countFades();
  for (const [i, m] of w.model.markets.entries()) {
    if (m.status !== 'open') continue;
    if (m.paused) await step(w, [new PauseEv(i, false)]);
    await step(w, [i % 3 === 2 ? new VoidEv(i, true) : new ResolveEv(i, i % 2 === 0 ? 'yes' : 'no')]);
  }
  expect(
    w.model.markets.every((m) => m.status !== 'open'),
    'every market has ended',
  ).toBe(true);
}

function property(types: string[], fade = false) {
  return fc.asyncProperty(
    configs(types).map((config) => ({ ...config, fade })),
    fc.commands(fade ? [...commandArbitraries(), ...fadeCommands(), ...fadeCommands()] : commandArbitraries(), {
      maxCommands: MAX_COMMANDS,
      size: SIZE,
    }),
    async (config, commands) => {
      const world = await World.create(config);
      try {
        await fc.asyncModelRun(() => ({ model: world.model, real: world }), commands);
        await finish(world);
      } finally {
        for (const [tag, n] of world.counts) totals.set(tag, (totals.get(tag) ?? 0) + n);
        for (const [phase, ms] of world.timings) times.set(phase, (times.get(phase) ?? 0) + ms);
      }
    },
  );
}

function report(): string {
  return [...totals]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([tag, n]) => `${tag}: ${n}`)
    .join(', ');
}

/** A long run (`npm run fuzz:book -- --runs=N`) takes about a second a run here: its timeout grows with N; a hang still ends. */
const LONG_RUN_TIMEOUT_MS = Math.max(900_000, (env('FUZZ_RUNS') ?? 0) * 3_000);

describe('F-219-fuzz: the money of the whole book market', () => {
  it(
    'F-219-fuzz-runs: random sequences hold every rule of MONEY.md after every step',
    async () => {
      const types = makerTypes();
      const seed = env('FUZZ_SEED');
      const path = process.env.FUZZ_PATH?.trim() || undefined;
      const plan =
        seed !== undefined
          ? [{ seed, numRuns: env('FUZZ_RUNS') ?? 100 }]
          : [
              ...FIXED_SEEDS.map((s) => ({ seed: s, numRuns: RUNS_PER_FIXED_SEED })),
              { seed: Math.floor(Math.random() * 2 ** 31), numRuns: RANDOM_RUNS },
            ];
      const started = Date.now();
      console.log(
        [
          `fuzz: makers ${types.join(', ')}; seeds ${plan.map((p) => `${p.seed} x${p.numRuns}`).join(', ')}; up to ${MAX_COMMANDS} commands a run`,
          `fuzz: in this build: ${features.active.map((f) => f.name).join(', ') || 'none of the features to come'}`,
          ...features.absent.map((a) => `fuzz: skipped ${a.name}: ${a.why}`),
          ...features.unwired.map((f) => `fuzz: NOT WIRED ${f.name}`),
          `fuzz: to run a seed again: npm run fuzz:book -- --seed=<seed> --runs=<runs>`,
        ].join('\n'),
      );
      for (const { seed: s, numRuns } of plan) {
        try {
          await fc.assert(property(types), {
            seed: s,
            numRuns,
            path,
            // A run can take a while on a slow machine; a hang is a finding too (a deadlock), and is cut by the test's timeout.
            verbose: fc.VerbosityLevel.None,
            // The shrunk list is printed by fast-check; the log of the failing run is in the error.
            reporter: undefined,
          });
        } catch (error) {
          console.log(
            `fuzz: FAILED on seed ${s} (${numRuns} runs). Run it again: npm run fuzz:book -- --seed=${s} --runs=${numRuns}${path ? ` (path ${path})` : ''}`,
          );
          throw error;
        }
      }
      console.log(
        `fuzz: ${((Date.now() - started) / 1000).toFixed(1)} s (${[...times].map(([phase, ms]) => `${phase} ${(ms / 1000).toFixed(1)}`).join(', ')}). Covered: ${report()}`,
      );
      if (seed === undefined) {
        // The run is quiet if it covers nothing: a floor of what the sequences must reach.
        for (const tag of [
          'trade filled',
          'trade redeemed a pair',
          'trade replayed',
          'concurrent pair',
          'resolve yes',
          'resolve no',
          'void done',
        ]) {
          expect(totals.get(tag) ?? 0, `the fuzz never reached "${tag}"`).toBeGreaterThan(0);
        }
      }
    },
    LONG_RUN_TIMEOUT_MS,
  );

  it('F-219-fuzz-fade: with the gradual fade and no hold, pulls and re-quotes keep every rule of MONEY.md', async () => {
    // The scenario of the gradual fade (#219, owner Dec 5): resting orders pull the book maker's quotes a quarter at a
    // time, cancels and fills re-quote them, and markets with part of a side pulled trade, resolve and void. The fade
    // moves no money, so every rule the main run holds holds here too; the floor makes sure the fade did happen.
    if (!features.active.some((f) => f.name.startsWith('limit orders'))) return;
    const types = makerTypes();
    if (!types.includes('book')) return;
    const before = new Map(totals);
    const seeds = env('FUZZ_SEED') !== undefined ? [env('FUZZ_SEED')!] : [219, 4_242, 31_337];
    for (const seed of seeds) {
      try {
        await fc.assert(property(types, true), {
          seed,
          numRuns: env('FUZZ_RUNS') ?? 8,
          verbose: fc.VerbosityLevel.None,
        });
      } catch (error) {
        console.log(`fuzz: the fade scenario FAILED on seed ${seed}`);
        throw error;
      }
    }
    const got = (tag: string) => (totals.get(tag) ?? 0) - (before.get(tag) ?? 0);
    console.log(
      `fuzz: the fade scenario: ${['fade out', 'fade partial', 'fade in', 'fade reanchor'].map((t) => `${t} ${got(t)}`).join(', ')}`,
    );
    for (const tag of ['fade out', 'fade partial', 'fade in'])
      expect(got(tag), `the fade scenario never reached "${tag}"`).toBeGreaterThan(0);
  }, 900_000);

  it('F-219-fuzz-coverage: every feature of the book market that is in this build is wired into the fuzz', () => {
    expect(
      features.unwired.map((f) => f.name),
      'These features are in this build but the fuzz does not run them. Write their wiring in tests/integration/fuzz/features.ts (platform/AGENTS.md, "The money fuzz").',
    ).toEqual([]);
  });

  describe('the fuzz has teeth: it finds what is wrong', () => {
    /** A world with one bought position, for the checks below to damage. */
    async function boughtWorld(maker = 'lmsr'): Promise<World> {
      const w = await World.create({ feeBps: 100, shareBps: 0, makers: [maker, maker, maker] });
      await step(w, [
        new TradeEv({ trader: 't0', market: 0, side: 'yes', shares: 20_000_000n, maxCost: NO_LIMIT, key: null }, 'buy'),
      ]);
      await step(w, [
        new TradeEv({ trader: 't1', market: 0, side: 'no', shares: 5_000_000n, maxCost: NO_LIMIT, key: null }, 'buy'),
      ]);
      return w;
    }

    it('F-219-fuzz-teeth-money: a micro-unit that appears out of nowhere is found at once (invariant 11)', async () => {
      const w = await boughtWorld();
      await db.execute(sql`update accounts set balance_micro = balance_micro + 1 where handle = 't2'`);
      await expect(step(w, [new ResolveEv(2, 'yes')])).rejects.toThrow(Violation);
    });

    it('F-219-fuzz-teeth-pot: a fee pot that does not match its orders is found (MONEY rule 4)', async () => {
      const w = await boughtWorld();
      const [row] = await db.select().from(markets).where(eq(markets.id, w.model.markets[0].id));
      await db
        .update(markets)
        .set({ feePotMicro: row.feePotMicro + 1n })
        .where(eq(markets.id, row.id));
      await expect(step(w, [new ResolveEv(2, 'no')])).rejects.toThrow(/pot/);
    });

    it('F-219-fuzz-teeth-position: a position with no shares behind it is found (MONEY rule 4)', async () => {
      const w = await boughtWorld();
      await db.execute(sql`update positions set shares_micro = shares_micro + 1 where shares_micro > 0`);
      await expect(step(w, [new ResolveEv(2, 'no')])).rejects.toThrow(Violation);
    });

    it('F-219-fuzz-teeth-undo: a refused order that still wrote something is found', async () => {
      const w = await boughtWorld();
      // A refused order (more than the account holds) whose database call is made to leave a trace: the fingerprint of the
      // tables must differ. Done by writing to the account in the same breath as the refusal.
      const poor = w.traders[4];
      const ev = new TradeEv(
        { trader: 't4', market: 0, side: 'yes', shares: 900_000_000n, maxCost: NO_LIMIT, key: null },
        'buy',
      );
      const run = ev.run.bind(ev);
      ev.run = async (world) => {
        await run(world);
        await db.update(accounts).set({ displayName: 'changed by a refusal' }).where(eq(accounts.id, poor.id));
      };
      await expect(step(w, [ev])).rejects.toThrow(/refused operation changed the database/);
    });
  });
});
