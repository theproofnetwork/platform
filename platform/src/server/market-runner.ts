import { and, count, eq, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { orders, restingOrders } from '@/db/schema';
import { DEFAULT_LEASE_MS, DEFAULT_MAX_WAIT_MS, type MarketQueueClient } from './market-queue';
import { getRunnerAutoThreshold, getRunnerOverrides, type RunnerChoice, type RunnerOverrides } from './runner-settings';
import { background } from './runtime';

/**
 * The market runner (#363, step 2: one writer per market): a serialiser in front of the engine's order path,
 * **ready, and off.**
 *
 * The order handler runs its engine call through `runForMarket(marketId, fn, ...args)` (`fn(...args)`, a closure with no
 * arguments does as well). What happens then is chosen per market:
 *
 * - `inline` runs `fn` at once: what the code did before, with no extra call, read or wait. The default.
 * - `isolated` first asks the market's queue (a Durable Object per market on Cloudflare, `market-queue-do.ts`) for its
 *   turn, runs `fn` in this Worker, then gives the turn back. The orders of a busy market wait in the queue, which holds
 *   no database connection, instead of waiting for its row lock holding one each.
 *
 * **Correctness never depends on it.** `fn` is the same engine call either way: its transaction takes `lockMarket`
 * (`engine.ts`) and settles the money as it always did, so the invariants (2, 3, 4, 11) hold with the runner on, off,
 * or broken. The queue only decides who arrives at that lock next. When it cannot answer (no binding, an error, no
 * turn in `DEFAULT_MAX_WAIT_MS`, too many waiting) the order runs inline, as if there were no queue: the choice is
 * to fail open, because the database lock is the real serialiser, and a refused order would be worse than a slow one.
 * `fn` itself is never run twice and its errors are never swallowed: only the queue's own failures fall back.
 *
 * Which markets: the Worker's mode `MARKET_RUNNER` (`inline`, the default, `isolated`, or `auto`) and two admin
 * settings that need no deploy (`runner-settings.ts`): a choice for single markets, and, for `auto`, the orders a
 * minute above which a market goes through the queue (0, the default, never).
 */

export type RunnerKind = RunnerChoice;
export type RunnerMode = RunnerKind | 'auto';

/** What `MARKET_RUNNER` says; anything but a known word is `inline`, so that a typo can only turn it off. */
export function parseRunnerMode(raw: string | null | undefined): RunnerMode {
  const word = raw?.trim().toLowerCase();
  return word === 'isolated' || word === 'auto' ? word : 'inline';
}

/**
 * Which runner a market gets. Mode `inline` wins over everything: it is the off switch, and settings are not even read.
 * Then a market's own choice, then mode `isolated`, then (`auto`) the market's orders in the last minute against the
 * threshold; a threshold of 0 is never. `ordersPerMinute` is asked only when it decides.
 */
export async function chooseRunner(input: {
  mode: RunnerMode;
  override: RunnerKind | null;
  threshold: number;
  ordersPerMinute: () => Promise<number>;
}): Promise<RunnerKind> {
  if (input.mode === 'inline') return 'inline';
  if (input.override) return input.override;
  if (input.mode === 'isolated') return 'isolated';
  if (input.threshold <= 0) return 'inline';
  return (await input.ordersPerMinute()) > input.threshold ? 'isolated' : 'inline';
}

export interface MarketRunner {
  run<A extends unknown[], T>(marketId: string, fn: (...args: A) => Promise<T>, ...args: A): Promise<T>;
}

/** Today's behaviour. */
export const inlineRunner: MarketRunner = { run: (_marketId, fn, ...args) => fn(...args) };

export interface RunnerStats {
  inline: number;
  isolated: number;
  /** Orders that wanted the queue and went on without a turn: no answer, an error, too long a wait. */
  fellBack: number;
}

export interface IsolatedOptions {
  maxWaitMs?: number;
  leaseMs?: number;
  /** Gives the turn back after `fn` ended; by default in the background, so that the response does not wait for it. */
  after?: (work: Promise<unknown>) => void;
  onFallback?: (reason: unknown) => void;
}

/** Waits for its turn in the market's queue, runs `fn` in this process, gives the turn back. */
export function isolatedRunner(
  queue: MarketQueueClient,
  stats?: RunnerStats,
  options: IsolatedOptions = {},
): MarketRunner {
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const after = options.after ?? ((work) => background('market queue release', () => work));
  const fallBack =
    options.onFallback ?? ((reason) => console.error('[market-runner] no turn from the queue, running inline', reason));

  const release = (marketId: string, ticket: string) => {
    try {
      after(
        queue.release(marketId, ticket).catch((err: unknown) => console.error('[market-runner] release failed', err)),
      );
    } catch (err) {
      console.error('[market-runner] release failed', err);
    }
  };

  /** A turn, or `null`: no answer in time, an error, or a queue that said no. Never throws. */
  async function turn(marketId: string): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const asked = queue.acquire(marketId, maxWaitMs, leaseMs);
      // The queue answers within `maxWaitMs`; a little more is for the hop. A turn that comes later than that is no
      // one's, and is given back at once instead of holding the market for its lease.
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), maxWaitMs + 2_000);
      });
      const got = await Promise.race([asked, late]);
      if (got === 'late') {
        asked.then((ticket) => ticket && release(marketId, ticket)).catch(() => {});
        fallBack('no answer');
        return null;
      }
      if (got === null) fallBack('no turn in time, or the queue was full');
      return got;
    } catch (err) {
      fallBack(err);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async run(marketId, fn, ...args) {
      if (stats) stats.isolated++;
      const ticket = await turn(marketId);
      if (ticket === null && stats) stats.fellBack++;
      try {
        return await fn(...args);
      } finally {
        if (ticket !== null) release(marketId, ticket);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// what the Worker knows
// ---------------------------------------------------------------------------

/** Everything the selection reads, so that a test or the load script can stand each one in. */
export interface RunnerWorld {
  mode(): RunnerMode;
  settings(): Promise<{ threshold: number; overrides: RunnerOverrides }>;
  ordersPerMinute(marketId: string): Promise<number>;
  queue(): MarketQueueClient | null;
  /** Where the isolated runner's options come from; defaults are the queue's own. */
  isolated?: IsolatedOptions;
}

/** How long a Worker isolate keeps what it read: a settings change reaches every Worker within this, no deploy. */
export const SETTINGS_TTL_MS = 5_000;
/** A market's rate a few seconds old is as good as now's, and costs a query at most that often. */
export const RATE_TTL_MS = 5_000;
const MAX_RATES = 1_000;

/** Reads `load` at most once in `ttlMs`, orders that ask meanwhile sharing the read; a failed read is not kept. */
function kept<T>(ttlMs: number, load: () => Promise<T>, now: () => number) {
  let value: { at: number; read: Promise<T> } | undefined;
  const get = (): Promise<T> => {
    if (value && now() - value.at < ttlMs) return value.read;
    const entry = { at: now(), read: load() };
    value = entry;
    entry.read.catch(() => {
      if (value === entry) value = undefined;
    });
    return entry.read;
  };
  get.forget = () => {
    value = undefined;
  };
  return get;
}

/**
 * The orders a market took in the last minute: its market orders (`orders`, which holds a limit order's fills too) and
 * the limit orders that came to rest (`resting_orders`, one row each). Two cheap counts, each on its market's index.
 */
export async function ordersInLastMinute(marketId: string, database = getDb()): Promise<number> {
  const [market] = await database
    .select({ n: count() })
    .from(orders)
    .where(and(eq(orders.marketId, marketId), sql`${orders.createdAt} > now() - interval '60 seconds'`));
  const [resting] = await database
    .select({ n: count() })
    .from(restingOrders)
    .where(and(eq(restingOrders.marketId, marketId), sql`${restingOrders.createdAt} > now() - interval '60 seconds'`));
  return Number(market?.n ?? 0) + Number(resting?.n ?? 0);
}

let queueOfWorker: MarketQueueClient | null = null;
/** Set where the Worker has the binding (`worker.ts`); without it `isolated` runs inline. */
export function setMarketQueue(queue: MarketQueueClient | null): void {
  queueOfWorker = queue;
}

export function createMarketRunner(world: RunnerWorld, now: () => number = Date.now) {
  const stats: RunnerStats = { inline: 0, isolated: 0, fellBack: 0 };
  const settings = kept(SETTINGS_TTL_MS, world.settings, now);
  const rates = new Map<string, { at: number; n: Promise<number> }>();
  const rate = (marketId: string): Promise<number> => {
    const known = rates.get(marketId);
    if (known && now() - known.at < RATE_TTL_MS) return known.n;
    const entry = { at: now(), n: world.ordersPerMinute(marketId) };
    if (rates.size >= MAX_RATES) rates.delete(rates.keys().next().value!);
    rates.set(marketId, entry);
    entry.n.catch(() => {
      if (rates.get(marketId) === entry) rates.delete(marketId);
    });
    return entry.n;
  };
  let warned = false;

  /** Never throws: a failed read of a setting or a rate is `inline`, which is what there was before. */
  async function kindFor(marketId: string): Promise<RunnerKind> {
    const mode = world.mode();
    if (mode === 'inline') return 'inline';
    try {
      const { threshold, overrides } = await settings();
      return await chooseRunner({
        mode,
        override: overrides[marketId.toLowerCase()] ?? null,
        threshold,
        ordersPerMinute: () => rate(marketId),
      });
    } catch (err) {
      console.error('[market-runner] could not choose, running inline', err);
      return 'inline';
    }
  }

  return {
    stats,
    kindFor,
    /** Forgets what was read, so that the next order reads again: after a change of the settings made here. */
    forget() {
      settings.forget();
      rates.clear();
    },
    async run<A extends unknown[], T>(marketId: string, fn: (...args: A) => Promise<T>, ...args: A): Promise<T> {
      // Off: no read, no wait, no object made. This is every order unless an operator turned the runner on.
      if (world.mode() === 'inline') return fn(...args);
      const kind = await kindFor(marketId);
      const queue = kind === 'isolated' ? world.queue() : null;
      if (kind === 'isolated' && !queue && !warned) {
        warned = true;
        console.error('[market-runner] a market is meant to be isolated, but this Worker has no MARKET_QUEUE: inline');
      }
      if (!queue) {
        stats.inline++;
        return fn(...args);
      }
      return isolatedRunner(queue, stats, world.isolated).run(marketId, fn, ...args);
    },
  };
}

/** The Worker's own: its mode from `MARKET_RUNNER`, the settings from the database, the queue from its binding. */
const worker = createMarketRunner({
  mode: () => parseRunnerMode(process.env.MARKET_RUNNER),
  settings: async () => {
    const database = getDb();
    return { threshold: await getRunnerAutoThreshold(database), overrides: await getRunnerOverrides(database) };
  },
  ordersPerMinute: (marketId) => ordersInLastMinute(marketId),
  queue: () => queueOfWorker,
});

/** A change of the settings made in this Worker is seen at once; other Workers see it within `SETTINGS_TTL_MS`. */
export function forgetRunnerReads(): void {
  worker.forget();
}

/**
 * The one call at the order entry points (`api/handlers.ts`): `fn` is the engine function and `args` its arguments, run
 * in this Worker whatever the choice, so that nothing is serialised and every error is the engine's own.
 */
export function runForMarket<A extends unknown[], T>(
  marketId: string,
  fn: (...args: A) => Promise<T>,
  ...args: A
): Promise<T> {
  return worker.run(marketId, fn, ...args);
}
