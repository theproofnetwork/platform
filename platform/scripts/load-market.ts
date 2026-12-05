import 'dotenv/config';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@/db/schema';
import { getPool } from '@/db';
import { trade } from '@/server/engine';
import { cancelLimitOrder, placeLimitOrder } from '@/server/limit-orders';
import { LocalQueue, type MarketQueueClient } from '@/server/market-queue';
import { inlineRunner, isolatedRunner, type MarketRunner, type RunnerStats } from '@/server/market-runner';
import { checkMoney } from '@/server/money-check';
import { makeMarket, makeTrader } from '../tests/integration/helpers';

/**
 * Numbers for the isolated market runner (issue #363, `market-runner.ts`): N concurrent clients place orders on ONE
 * market of a local Postgres, through the real engine (`trade`), once with the orders sent straight to the database
 * ("inline", today) and once through a serial queue in front of it (the Durable Object's stand-in, `LocalQueue`).
 * It prints, for each, the orders a second, the latency (p50, p99, max), the orders that timed out waiting for the
 * market's row lock, deadlocks, and, sampled from `pg_stat_activity` every 50 ms, the most backends that waited for a
 * lock and the most connections in use.
 *
 *   npm run load:market                                   # 1, 4, 16 and 64 clients, 4 s each, no network delay
 *   npm run load:market -- --rtt-ms 5 --hop-ms 3          # a database 5 ms away (a round trip per statement), a queue 3 ms away
 *   npm run load:market -- --clients 64,256 --statement-timeout-ms 2000
 *   npm run load:market -- --book                         # a book market; of each four calls of a client one places a limit order, one cancels it, two are market orders
 *   npm run load:market -- --repeat 3                     # each cell three times, interleaved; the table shows the median
 *
 * A **scratch database only**: it makes accounts, markets and orders and keeps them. It refuses a database that is not
 * on this machine unless `--allow-remote` is given. Each client is a "request": its own connection, as a Worker's request
 * has its own pool. `--rtt-ms` delays every statement by that much before it is sent, which is what a round trip to a
 * database over Hyperdrive costs; a trade is about 30 statements in a transaction that holds the market's lock throughout.
 * `--hop-ms` is the round trip to the queue, paid once to ask for the turn; giving the turn back is not waited for.
 */

const { values } = parseArgs({
  options: {
    clients: { type: 'string', default: '1,4,16,64' },
    seconds: { type: 'string', default: '4' },
    'rtt-ms': { type: 'string', default: '0' },
    'hop-ms': { type: 'string', default: '3' },
    'statement-timeout-ms': { type: 'string', default: '15000' },
    'max-orders': { type: 'string', default: '1500' },
    repeat: { type: 'string', default: '1' },
    modes: { type: 'string', default: 'inline,queue' },
    book: { type: 'boolean' },
    json: { type: 'boolean' },
    'allow-remote': { type: 'boolean' },
  },
});

const CLIENTS = values.clients!.split(',').map(Number);
const SECONDS = Number(values.seconds);
const RTT_MS = Number(values['rtt-ms']);
const HOP_MS = Number(values['hop-ms']);
const STATEMENT_TIMEOUT_MS = Number(values['statement-timeout-ms']);
const MAX_ORDERS = Number(values['max-orders']);
const REPEAT = Number(values.repeat);
const MODES = values.modes!.split(',') as ('inline' | 'queue')[];
const MAX_COST = 10n ** 15n;
const APP = 'load-market';
const BOOK = Boolean(values.book);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A delay of a few milliseconds that is a few milliseconds: on Windows `setTimeout(5)` takes 15 ms (the system timer's
 * step), which made every simulated round trip three times too long. Short ones wait by looking at the clock between
 * turns of the event loop (it costs a little CPU while they last); long ones, such as the pause between samples, don't need it.
 */
async function delay(ms: number): Promise<void> {
  if (ms >= 25) return sleep(ms);
  const until = performance.now() + ms;
  while (performance.now() < until) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Every statement waits `RTT_MS` first, as a round trip to a remote database would: `pg`'s one place of sending. */
function simulateDistance(): void {
  if (RTT_MS <= 0) return;
  const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  (pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }).query = function (
    this: unknown,
    ...args: unknown[]
  ) {
    // Only the clients' own connections are far away: not the sampler's, nor the event log's.
    const mine =
      (this as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name === APP;
    if (!mine) return original.apply(this, args);
    if (typeof args[args.length - 1] === 'function') {
      void delay(RTT_MS).then(() => original.apply(this, args));
      return undefined;
    }
    return delay(RTT_MS).then(() => original.apply(this, args));
  };
}

const errorCode = (err: unknown): string | undefined => {
  for (let e = err as { code?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (e.code) return e.code;
  }
  return undefined;
};

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

interface Cell {
  clients: number;
  mode: string;
  orders: number;
  perSecond: number;
  p50: number;
  p99: number;
  max: number;
  /** Cancelled by `statement_timeout` while waiting for the market's row lock (the 15 s of production). */
  timeouts: number;
  deadlocks: number;
  otherErrors: number;
  /** Queue only: orders that got no turn and went to the database anyway. */
  fellBack: number;
  /** The most backends the sampler saw waiting for a lock at once, and the mean over the samples. */
  peakLockWaiters: number;
  meanLockWaiters: number;
  /** The most connections of the clients the sampler saw (in a transaction or running a statement). */
  peakBusyConnections: number;
}

/** The queue as a Durable Object is reached: `HOP_MS` to ask for the turn, giving it back is sent without waiting. */
function distantQueue(local: MarketQueueClient): MarketQueueClient {
  return {
    async acquire(marketId, maxWaitMs, leaseMs) {
      await delay(HOP_MS / 2);
      const ticket = await local.acquire(marketId, maxWaitMs, leaseMs);
      await delay(HOP_MS / 2);
      return ticket;
    },
    async release(marketId, ticket) {
      await delay(HOP_MS / 2);
      await local.release(marketId, ticket);
    },
  };
}

async function runCell(
  clients: number,
  mode: 'inline' | 'queue',
  traders: { id: string }[],
  admin: pg.Pool,
): Promise<Cell> {
  const creator = await makeTrader(`load-creator-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const market = await makeMarket(
    creator.id,
    `load-${Date.now()}-${clients}-${mode}`,
    undefined,
    BOOK ? 'book' : undefined,
  );
  const marketId = market.marketId as string;

  const stats: RunnerStats = { inline: 0, isolated: 0, fellBack: 0 };
  const runner: MarketRunner =
    mode === 'inline' ? inlineRunner : isolatedRunner(distantQueue(new LocalQueue()), stats, { onFallback: () => {} });

  // One connection for each client, warm before the clock starts.
  const pools = Array.from(
    { length: clients },
    () =>
      new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        max: 1,
        statement_timeout: STATEMENT_TIMEOUT_MS,
        idle_in_transaction_session_timeout: 15_000,
        application_name: APP,
      }),
  );
  const dbs = pools.map((p) => drizzle(p, { schema }));
  await Promise.all(pools.map((p) => p.query('select 1')));

  const deadlocksBefore = Number(
    (await admin.query('select deadlocks from pg_stat_database where datname = current_database()')).rows[0].deadlocks,
  );
  const latencies: number[] = [];
  let timeouts = 0;
  let deadlocks = 0;
  let otherErrors = 0;
  let started = 0;
  const samples = { waiters: [] as number[], busy: [] as number[] };
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const { rows } = await admin.query(
        `select count(*) filter (where wait_event_type = 'Lock')::int as waiters,
                count(*) filter (where state in ('active', 'idle in transaction'))::int as busy
           from pg_stat_activity where application_name = $1`,
        [APP],
      );
      samples.waiters.push(rows[0].waiters);
      samples.busy.push(rows[0].busy);
      await sleep(50);
    }
  })();

  const t0 = performance.now();
  const deadline = t0 + SECONDS * 1000;
  let lastDone = t0;
  await Promise.all(
    dbs.map(async (db, i) => {
      const side = i % 2 === 0 ? market.yes : market.no;
      const label: 'yes' | 'no' = i % 2 === 0 ? 'yes' : 'no';
      let resting: string | null = null;
      while (performance.now() < deadline && started < MAX_ORDERS) {
        started++;
        const shares = BigInt(1_000_000 + ((i * 7919 + started * 104729) % 2_000_000));
        const begun = performance.now();
        try {
          const turn = started % 4;
          if (BOOK && turn === 0) {
            // A limit order a little below the market: it rests (or crosses a little when the market has moved).
            const placed = await runner.run(
              marketId,
              placeLimitOrder,
              {
                accountId: traders[i].id,
                marketId,
                outcome: label,
                side: 'buy',
                sharesMicro: shares,
                limitLevel: 20 + ((i * 13 + started) % 30),
                timeInForce: 'GTC',
                postOnly: false,
                idempotencyKey: null,
                via: 'api',
              },
              db,
            );
            resting = placed.order.status === 'open' ? placed.order.id : null;
          } else if (BOOK && turn === 1 && resting) {
            const id = resting;
            resting = null;
            await runner.run(marketId, cancelLimitOrder, traders[i].id, id, db);
          } else {
            await runner.run(marketId, trade, traders[i].id, marketId, side, shares, MAX_COST, null, db, 'api');
          }
          const done = performance.now();
          latencies.push(done - begun);
          lastDone = Math.max(lastDone, done);
        } catch (err) {
          const code = errorCode(err);
          if (code === '57014') timeouts++;
          else if (code === '40P01') deadlocks++;
          else {
            otherErrors++;
            if (otherErrors === 1) console.error('first other error:', err);
          }
        }
      }
    }),
  );
  sampling = false;
  await sampler;
  await Promise.all(pools.map((p) => p.end()));
  const deadlocksAfter = Number(
    (await admin.query('select deadlocks from pg_stat_database where datname = current_database()')).rows[0].deadlocks,
  );

  const sorted = latencies.sort((a, b) => a - b);
  const seconds = (lastDone - t0) / 1000;
  return {
    clients,
    mode: mode === 'inline' ? 'inline' : `queue (hop ${HOP_MS} ms)`,
    orders: sorted.length,
    perSecond: seconds > 0 ? sorted.length / seconds : 0,
    p50: percentile(sorted, 50),
    p99: percentile(sorted, 99),
    max: sorted.at(-1) ?? 0,
    timeouts,
    deadlocks: Math.max(deadlocks, deadlocksAfter - deadlocksBefore),
    otherErrors,
    fellBack: stats.fellBack,
    peakLockWaiters: Math.max(0, ...samples.waiters),
    meanLockWaiters: samples.waiters.reduce((a, b) => a + b, 0) / Math.max(1, samples.waiters.length),
    peakBusyConnections: Math.max(0, ...samples.busy),
  };
}

/** The cell of several runs: the median of what varies with the machine, the worst of what is a peak, the sum of what is a count. */
function median(runs: Cell[]): Cell {
  const mid = (pick: (c: Cell) => number) => [...runs.map(pick)].sort((a, b) => a - b)[Math.floor(runs.length / 2)];
  const sum = (pick: (c: Cell) => number) => runs.reduce((total, c) => total + pick(c), 0);
  const most = (pick: (c: Cell) => number) => Math.max(...runs.map(pick));
  return {
    clients: runs[0].clients,
    mode: runs[0].mode,
    orders: mid((c) => c.orders),
    perSecond: mid((c) => c.perSecond),
    p50: mid((c) => c.p50),
    p99: mid((c) => c.p99),
    max: most((c) => c.max),
    timeouts: sum((c) => c.timeouts),
    deadlocks: sum((c) => c.deadlocks),
    otherErrors: sum((c) => c.otherErrors),
    fellBack: sum((c) => c.fellBack),
    peakLockWaiters: most((c) => c.peakLockWaiters),
    meanLockWaiters: mid((c) => c.meanLockWaiters),
    peakBusyConnections: most((c) => c.peakBusyConnections),
  };
}

function table(cells: Cell[]): string {
  const head =
    '| clients | runner | orders | orders/s | p50 ms | p99 ms | max ms | lock timeouts | deadlocks | fell back | peak lock waiters | mean lock waiters | peak busy connections |';
  const rule = head.replace(/[^|]/g, '-');
  const f = (n: number) => (n >= 100 ? n.toFixed(0) : n.toFixed(1));
  const rows = cells.map(
    (c) =>
      `| ${c.clients} | ${c.mode} | ${c.orders} | ${f(c.perSecond)} | ${f(c.p50)} | ${f(c.p99)} | ${f(c.max)} | ${c.timeouts} | ${c.deadlocks} | ${c.fellBack} | ${c.peakLockWaiters} | ${c.meanLockWaiters.toFixed(1)} | ${c.peakBusyConnections} |`,
  );
  return [head, rule, ...rows].join('\n');
}

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const { hostname, pathname } = new URL(url);
  if (!values['allow-remote'] && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) {
    throw new Error(
      `${hostname} is not on this machine: this writes accounts and orders; use a scratch database (or --allow-remote)`,
    );
  }
  console.error(
    `load:market on ${hostname}${pathname}: clients ${CLIENTS.join(',')}, ${SECONDS} s each, rtt ${RTT_MS} ms, hop ${HOP_MS} ms, statement timeout ${STATEMENT_TIMEOUT_MS} ms`,
  );
  simulateDistance();
  const admin = new pg.Pool({ connectionString: url, max: 2, application_name: `${APP}-sampler` });
  try {
    const run = Math.random().toString(36).slice(2, 7);
    const most = Math.max(...CLIENTS);
    // Rich enough to never run out: this measures the lock, not the balances.
    const traders = [];
    for (let i = 0; i < most; i++) traders.push(await makeTrader(`load-${run}-${i}`, 1_000_000_000_000n));
    // Interleaved, so that whatever else the machine does is shared by both runners alike.
    const runs = new Map<string, Cell[]>();
    for (let rep = 1; rep <= REPEAT; rep++) {
      for (const clients of CLIENTS) {
        for (const mode of MODES) {
          const cell = await runCell(clients, mode, traders, admin);
          runs.set(`${clients}|${mode}`, [...(runs.get(`${clients}|${mode}`) ?? []), cell]);
          console.error(
            `  ${clients} clients, ${cell.mode}: ${cell.orders} orders, ${cell.perSecond.toFixed(1)}/s (run ${rep})`,
          );
        }
      }
    }
    const cells = [...runs.values()].map(median);
    const report = await checkMoney();
    console.log(values.json ? JSON.stringify({ cells, moneyProblems: report.problems }, null, 2) : table(cells));
    console.error(
      report.problems.length === 0
        ? 'money:check after all runs: the books agree'
        : `money:check after all runs: ${report.problems.length} problem(s)`,
    );
    return report.problems.length === 0 ? 0 : 1;
  } finally {
    await admin.end();
    await getPool().end();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(2);
  },
);
