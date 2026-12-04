import type fc from 'fast-check';
import { sql } from 'drizzle-orm';
import { db } from '../helpers';
import type { Model } from './model';
import type { World } from './world';

/**
 * The seam for what the book market is still getting (#219): limit orders, a reversible fade of the maker's levels,
 * the withdrawal of one level. Each is built on its own branch and tested alone. This harness tests them together, and
 * has to run on a `main` that has none of them, so each is a row of `FEATURES`: how to tell the engine has it (a table
 * in the database, a function the engine exports), and, once someone has written it, its `wiring`.
 *
 * - **Not there:** the feature is skipped, and the test says so by name.
 * - **There, wired:** its commands join the random sequences, its tables are fingerprinted (a refused operation must leave
 *   them as they were), and the money it holds in a market's maker account (the escrow of a resting buy) is told to the
 *   rule "the maker holds its pool, its fee pot and this".
 * - **There, not wired:** `F-219-fuzz-coverage` fails and names the feature. A feature that lands with no fuzz coverage is
 *   what this harness exists to prevent. The way out is to write the wiring (`platform/AGENTS.md`, "The money fuzz").
 *
 * A wiring is a function of the world, so that it can read the traders and markets of the run.
 */
export interface Wiring {
  /** Tables the feature writes, by name: fingerprinted with the money tables. */
  tables: string[];
  /** What the feature holds in a market's maker account besides the pool and the fee pot: for open orders, their escrow. */
  holdsInMaker?: (marketId: string) => Promise<bigint>;
  /** Commands the feature adds: arbitraries of commands over the model and the world, as `commands.ts` builds its own. */
  commands?: () => fc.Arbitrary<fc.AsyncCommand<Model, World>>[];
}

export interface Feature {
  name: string;
  /** Tables whose presence shows the feature is in this build. */
  tables?: string[];
  /** Functions `@/server/engine` exports once it has the feature. */
  engine?: string[];
  /** Absent until someone has written it. */
  wiring?: Wiring;
}

/** Add the next feature here, with its detection; write its `wiring` in the same change that lands the feature. */
export const FEATURES: Feature[] = [
  {
    name: 'limit orders (place, partial fill, cancel)',
    tables: ['resting_orders'],
    engine: ['placeLimitOrder', 'cancelLimitOrder'],
  },
  { name: 'maker fade (fade out, fade in)', engine: ['fadeOut', 'fadeIn'] },
  { name: 'withdraw a level of the book', engine: ['withdrawLevel'] },
];

export interface Loaded {
  /** In this build, with their wiring. */
  active: Feature[];
  /** In this build, with no wiring: a failure of `F-219-fuzz-coverage`. */
  unwired: Feature[];
  /** Not in this build, and what showed it. */
  absent: { name: string; why: string }[];
}

let wired: Wiring[] = [];

/** What this build has, by looking at the database and at what the engine exports. Call once before the runs. */
export async function loadFeatures(): Promise<Loaded> {
  const rows = await db.execute<{ table_name: string }>(
    sql`select table_name from information_schema.tables where table_schema = 'public'`,
  );
  const tables = new Set(rows.rows.map((r) => r.table_name));
  const engine = (await import('@/server/engine')) as Record<string, unknown>;
  const loaded: Loaded = { active: [], unwired: [], absent: [] };
  for (const feature of FEATURES) {
    const byTable = (feature.tables ?? []).filter((t) => tables.has(t));
    const byEngine = (feature.engine ?? []).filter((name) => typeof engine[name] === 'function');
    if (byTable.length === 0 && byEngine.length === 0) {
      const looked = [...(feature.tables ?? []).map((t) => `table ${t}`), ...(feature.engine ?? []).map((n) => `engine.${n}`)];
      loaded.absent.push({ name: feature.name, why: `no ${looked.join(', no ')}` });
    } else if (feature.wiring) loaded.active.push(feature);
    else loaded.unwired.push(feature);
  }
  wired = loaded.active.map((f) => f.wiring!);
  return loaded;
}

/** The tables of the features in this run, for the fingerprint of a refused operation. */
export const featureTables = (): string[] => wired.flatMap((w) => w.tables);

/** What the features hold in this market's maker account (open orders' escrow): added to the pool and the pot. */
export async function featureHoldsInMaker(marketId: string): Promise<bigint> {
  let total = 0n;
  for (const w of wired) total += (await w.holdsInMaker?.(marketId)) ?? 0n;
  return total;
}

/** The commands the features in this run add. */
export const featureCommands = (): fc.Arbitrary<fc.AsyncCommand<Model, World>>[] =>
  wired.flatMap((w) => w.commands?.() ?? []);
