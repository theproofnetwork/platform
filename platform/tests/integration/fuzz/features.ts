import type fc from 'fast-check';
import { sql } from 'drizzle-orm';
import { db } from '../helpers';
import { limitOrders, limitOrdersNotLive } from './limit-orders';
import type { Model } from './model';
import type { Snapshot, World } from './world';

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
  /** The ids of the markets the feature has put orders in: from then on the model cannot predict their operations (`MMarket.opaque`). */
  marketsWithOrders?: () => Promise<string[]>;
  /** Rules of the feature that need no model: what an open order holds, what an ended market must have given back. */
  invariants?: (w: World, snap: Snapshot) => Promise<string[]>;
  /** Commands the feature adds: arbitraries of commands over the model and the world, as `commands.ts` builds its own. */
  commands?: () => fc.Arbitrary<fc.AsyncCommand<Model, World>>[];
}

export interface Feature {
  name: string;
  /** Tables whose presence shows the feature is in this build. */
  tables?: string[];
  /** Functions a module exports once it has the feature: the module (by its `@/` path) and the names. */
  exports?: { module: string; names: string[] }[];
  /** Absent until someone has written it. */
  wiring?: Wiring;
  /** Why the feature is in the build but cannot run yet (a contract with a stub behind it): `null` when it can. */
  notLive?: () => Promise<string | null>;
}

/** Add the next feature here, with its detection; write its `wiring` in the same change that lands the feature. */
export const FEATURES: Feature[] = [
  {
    name: 'limit orders (place, partial fill, cancel)',
    tables: ['resting_orders'],
    exports: [{ module: '@/server/limit-orders', names: ['placeLimitOrder', 'cancelLimitOrder'] }],
    wiring: limitOrders,
    notLive: limitOrdersNotLive,
  },
  { name: 'maker fade (fade out, fade in)', exports: [{ module: '@/server/engine', names: ['fadeOut', 'fadeIn'] }] },
  { name: 'withdraw a level of the book', exports: [{ module: '@/server/engine', names: ['withdrawLevel'] }] },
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
  const modules = new Map<string, Record<string, unknown> | null>();
  const exportsOf = async (path: string) => {
    if (!modules.has(path)) {
      // By a name TypeScript does not look up: a module that is not in this build is not an error here.
      modules.set(
        path,
        await import(/* @vite-ignore */ path).then(
          (m: Record<string, unknown>) => m,
          () => null,
        ),
      );
    }
    return modules.get(path)!;
  };
  const loaded: Loaded = { active: [], unwired: [], absent: [] };
  for (const feature of FEATURES) {
    const byTable = (feature.tables ?? []).filter((t) => tables.has(t));
    const byExport: string[] = [];
    const looked = (feature.tables ?? []).map((t) => `table ${t}`);
    for (const { module, names } of feature.exports ?? []) {
      const found = await exportsOf(module);
      for (const name of names) {
        looked.push(`${module.split('/').pop()}.${name}`);
        if (found && typeof found[name] === 'function') byExport.push(name);
      }
    }
    if (byTable.length === 0 && byExport.length === 0) {
      loaded.absent.push({ name: feature.name, why: `no ${looked.join(', no ')}` });
    } else if (!feature.wiring) loaded.unwired.push(feature);
    else {
      const notLive = await feature.notLive?.();
      if (notLive) loaded.absent.push({ name: feature.name, why: `in the build but not live: ${notLive}` });
      else loaded.active.push(feature);
    }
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

/** The ids of the markets any feature has put orders in. */
export async function featureMarketsWithOrders(): Promise<Set<string>> {
  const ids = await Promise.all(wired.map((w) => w.marketsWithOrders?.() ?? []));
  return new Set(ids.flat());
}

/** What the rules of the features in this run find wrong. */
export async function featureInvariants(w: World, snap: Snapshot): Promise<string[]> {
  return (await Promise.all(wired.map((x) => x.invariants?.(w, snap) ?? []))).flat();
}

/** The commands the features in this run add. */
export const featureCommands = (): fc.Arbitrary<fc.AsyncCommand<Model, World>>[] =>
  wired.flatMap((w) => w.commands?.() ?? []);
