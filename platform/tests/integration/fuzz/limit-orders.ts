import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { sql } from 'drizzle-orm';
import { db } from '../helpers';
import { attempt, BOOK_REFUSALS, Ev, type Outcome } from './events';
import type { Wiring } from './features';
import { type Model, type Side } from './model';
import { step } from './run';
import type { World } from './world';

/**
 * Limit orders in the fuzz (#219, `server/limit-orders.ts`, `lib/matching.ts`): placing a limit order that crosses the
 * book, rests, or fills in part, and cancelling one. Written against the contract the engine published (`placeLimitOrder`,
 * `cancelLimitOrder`, the refusals `limit_orders_unsupported`, `self_cross`, `too_many_orders`, `order_not_open`,
 * `too_many_fills`); wired into the run by `features.ts` once the engine behind it is live.
 *
 * The model does not keep a book. What it cannot predict (who got which fill, what an order that met a resting one
 * paid) is read back from the database after the operation (`Model.stale`, `World.resync`), and the rules hold it: every
 * balance adds up, a resting buy's escrow is in its market's maker account and the maker holds its pool, its pot and that,
 * a resting sale's shares are locked in the position, an ended market has no open order, a refused order or cancel
 * changes nothing. A market that has had an order is `opaque` from then on: its trades, its resolution and its void are
 * checked the same way.
 */

/** The module, by a name TypeScript does not look up, so that this file compiles in a build that does not have it. */
const MODULE = '@/server/limit-orders';

interface LimitOrders {
  placeLimitOrder(input: {
    accountId: string;
    marketId: string;
    outcome: Side;
    side: 'buy' | 'sell';
    sharesMicro: bigint;
    limitLevel: number;
    idempotencyKey: string | null;
    via: null;
  }): Promise<{ order: { id: string }; fill: unknown; replayed: boolean }>;
  cancelLimitOrder(accountId: string, orderId: string): Promise<unknown>;
}

async function load(): Promise<LimitOrders> {
  return (await import(/* @vite-ignore */ MODULE)) as unknown as LimitOrders;
}

/** What a limit order or its cancel may be refused for, besides the market's state and a ban. */
const REFUSALS = new Set([...BOOK_REFUSALS, 'order_not_open', 'not_found', 'idempotency_conflict', 'market_closed']);

class PlaceLimitEv extends Ev {
  result?: Outcome<{ replayed: boolean }>;

  constructor(
    readonly trader: string,
    readonly market: number,
    readonly outcome: Side,
    readonly action: 'buy' | 'sell',
    readonly shares: bigint,
    readonly level: number,
    readonly key: string | null,
  ) {
    super();
  }

  describe(): string {
    const r = this.result;
    return `${this.trader} places a limit order on m${this.market}: ${this.action} ${this.shares} ${this.outcome} at ${this.level}%${this.key ? ` key ${this.key}` : ''} -> ${r === undefined ? 'not run' : r.ok ? (r.value.replayed ? 'replayed' : 'placed') : `refused ${r.code}`}`;
  }

  async run(w: World): Promise<void> {
    const { placeLimitOrder } = await load();
    const m = w.model.markets[this.market];
    this.result = await attempt(() =>
      placeLimitOrder({
        accountId: w.id(this.trader),
        marketId: m.id,
        outcome: this.outcome,
        side: this.action,
        sharesMicro: this.shares,
        limitLevel: this.level,
        idempotencyKey: this.key,
        via: null,
      }),
    );
  }

  changed(): boolean {
    return this.result?.ok === true && !this.result.value.replayed;
  }

  override tags(): string[] {
    const r = this.result;
    return [!r ? 'limit order' : r.ok ? 'limit order placed' : `limit order refused: ${r.code}`];
  }

  apply(model: Model): string[] {
    const r = this.result!;
    const m = model.markets[this.market];
    const refusal =
      m.status !== 'open'
        ? 'market_not_open'
        : m.paused
          ? 'market_paused'
          : model.banned.has(this.trader)
            ? 'account_banned'
            : null;
    if (!r.ok) {
      // The market's state and a ban, or what the book says (a maker with no book refuses every order).
      return r.code === refusal || REFUSALS.has(r.code)
        ? []
        : [`refused with ${r.code}, which is not a refusal of a limit order`];
    }
    if (refusal) return [`placed on a market that is ${refusal.replace('market_', '').replace('_', ' ')}`];
    model.stale = true;
    m.opaque = true;
    return [];
  }
}

class CancelLimitEv extends Ev {
  result?: Outcome<unknown>;

  constructor(
    readonly trader: string,
    readonly orderId: string,
  ) {
    super();
  }

  describe(): string {
    const r = this.result;
    return `${this.trader} cancels limit order ${this.orderId.slice(0, 8)} -> ${r === undefined ? 'not run' : r.ok ? 'cancelled' : `refused ${r.code}`}`;
  }

  async run(w: World): Promise<void> {
    const { cancelLimitOrder } = await load();
    this.result = await attempt(() => cancelLimitOrder(w.id(this.trader), this.orderId));
  }

  changed(): boolean {
    return this.result?.ok === true;
  }

  override tags(): string[] {
    const r = this.result;
    return [!r ? 'limit cancel' : r.ok ? 'limit order cancelled' : `limit cancel refused: ${r.code}`];
  }

  apply(model: Model): string[] {
    const r = this.result!;
    if (!r.ok) return REFUSALS.has(r.code) ? [] : [`cancel was refused with ${r.code}`];
    // Cancelling is allowed while the market is paused or past its due date, and gives the escrow back: read back.
    model.stale = true;
    return [];
  }
}

class PlaceLimitCmd implements fc.AsyncCommand<Model, World> {
  constructor(
    readonly who: number,
    readonly market: number,
    readonly outcome: Side,
    readonly action: 'buy' | 'sell',
    readonly shares: number,
    readonly level: number,
    readonly keyed: boolean,
  ) {}
  check(): boolean {
    return true;
  }
  async run(_model: Model, w: World): Promise<void> {
    const ev = new PlaceLimitEv(
      `t${this.who % w.traders.length}`,
      this.market % w.model.markets.length,
      this.outcome,
      this.action,
      BigInt(this.shares),
      this.level,
      this.keyed ? w.nextKey() : null,
    );
    await step(w, [ev]);
  }
  toString(): string {
    return `limit order: t${this.who} m${this.market} ${this.action} ${this.shares} ${this.outcome} at ${this.level}%${this.keyed ? ' keyed' : ''}`;
  }
}

/**
 * Real depth on both sides of a market's price at once, for the fade scenario (#219, gradual fade): a resting bid
 * `off` percent below the last price and a resting ask (a buy of NO) as far above, of `shares` each. Two plain
 * limit orders, run one after the other; sizes from 15 to 240 shares reach every step of the rule on a market of
 * `K = 100` (`b* = 144`; 58 shares at one tick from 50% are 100% of `b*`).
 */
class QuoteBothCmd implements fc.AsyncCommand<Model, World> {
  constructor(
    readonly who: number,
    readonly market: number,
    readonly shares: number,
    readonly off: number,
  ) {}
  check(): boolean {
    return true;
  }
  async run(_model: Model, w: World): Promise<void> {
    const market = this.market % w.model.markets.length;
    const rows = await db.execute<{ headline: number | null }>(
      sql`select headline from markets where id = ${w.model.markets[market].id}`,
    );
    const price = Math.round((rows.rows[0]?.headline ?? 0.5) * 100);
    const bid = Math.min(98, Math.max(1, price - this.off));
    const ask = Math.min(99, Math.max(bid + 1, price + this.off));
    const trader = `t${this.who % 2}`;
    await step(w, [new PlaceLimitEv(trader, market, 'yes', 'buy', BigInt(this.shares), bid, null)]);
    await step(w, [new PlaceLimitEv(trader, market, 'no', 'buy', BigInt(this.shares), 100 - ask, null)]);
  }
  toString(): string {
    return `quote both sides: t${this.who % 2} m${this.market} ${this.shares} at ${this.off}% from the price`;
  }
}

/**
 * The fade scenario's extra commands: resting orders deep enough near the price for the book maker to pull its quotes,
 * and cancels, which take the depth away so that it re-quotes them.
 */
export const fadeCommands = (): fc.Arbitrary<fc.AsyncCommand<Model, World>>[] => [
  fc.nat().map((pick) => new CancelLimitCmd(pick)),
  fc
    .tuple(
      fc.nat(),
      fc.nat(),
      fc.constantFrom(15_000_000, 30_000_000, 60_000_000, 120_000_000, 240_000_000),
      fc.constantFrom(1, 2, 4),
    )
    .map(([who, market, size, off]) => new QuoteBothCmd(who, market, size, off)),
];

class CancelLimitCmd implements fc.AsyncCommand<Model, World> {
  constructor(readonly pick: number) {}
  check(): boolean {
    return true;
  }
  async run(_model: Model, w: World): Promise<void> {
    const open = await db.execute<{ id: string; account_id: string }>(
      sql`select id, account_id from resting_orders where status = 'open' order by seq`,
    );
    // None open: a cancel of an order that is not there, which must be refused and change nothing.
    const [row] =
      open.rows.length > 0 ? [open.rows[this.pick % open.rows.length]] : [{ id: randomUUID(), account_id: w.id('t0') }];
    await step(w, [new CancelLimitEv(w.names.get(row.account_id) ?? 't0', row.id)]);
  }
  toString(): string {
    return `cancel limit order #${this.pick}`;
  }
}

const shares = fc.oneof(
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 999_999 }) },
  { weight: 5, arbitrary: fc.integer({ min: 1_000_000, max: 40_000_000 }) },
  { weight: 1, arbitrary: fc.integer({ min: 40_000_000, max: 400_000_000 }) },
);
// The levels at and around the edges of the book, and a few in the middle.
const level = fc.constantFrom(1, 2, 10, 25, 49, 50, 51, 75, 98, 99);

/** The limit orders' wiring of the fuzz. */
export const limitOrders: Wiring = {
  tables: ['resting_orders'],
  holdsInMaker: async (marketId) => {
    const rows = await db.execute<{ held: string }>(
      sql`select coalesce(sum(escrow_micro), 0) as held from resting_orders where market_id = ${marketId} and status = 'open'`,
    );
    return BigInt(rows.rows[0].held);
  },
  marketsWithOrders: async () => {
    const rows = await db.execute<{ market_id: string }>(sql`select distinct market_id from resting_orders`);
    return rows.rows.map((r) => r.market_id);
  },
  invariants: async (w) => {
    const out: string[] = [];
    const [open, locked, closed] = await Promise.all([
      // An ended market has no open order and holds no escrow for one: they were cancelled and given back as it ended.
      db.execute<{ id: string; market_id: string }>(sql`
        select r.id, r.market_id from resting_orders r join markets m on m.id = r.market_id
        where r.status = 'open' and m.status <> 'open'`),
      // A resting sale's shares are locked in the position: it may not sell or redeem more than the rest.
      db.execute<{ account_id: string; outcome: string; market_id: string; locked: string; held: string }>(sql`
        select r.account_id, r.outcome, r.market_id, sum(r.remaining_micro) as locked,
          coalesce((select p.shares_micro from positions p join outcomes oc on oc.id = p.outcome_id
            where p.account_id = r.account_id and oc.market_id = r.market_id and oc.label = r.outcome), 0) as held
        from resting_orders r where r.status = 'open' and r.side = 'sell'
        group by r.account_id, r.outcome, r.market_id
        having sum(r.remaining_micro) >
          coalesce((select p.shares_micro from positions p join outcomes oc on oc.id = p.outcome_id
            where p.account_id = r.account_id and oc.market_id = r.market_id and oc.label = r.outcome), 0)`),
      // A closed order holds no escrow.
      db.execute<{ id: string }>(sql`select id from resting_orders where status <> 'open' and escrow_micro <> 0`),
    ]);
    for (const r of open.rows) out.push(`MONEY (limit orders): order ${r.id} is open in an ended market`);
    for (const r of locked.rows) {
      out.push(
        `MONEY (limit orders): ${w.names.get(r.account_id)} has ${r.locked} ${r.outcome} shares for sale but holds ${r.held}`,
      );
    }
    for (const r of closed.rows) out.push(`MONEY (limit orders): the closed order ${r.id} still holds escrow`);
    return out;
  },
  commands: () => [
    fc.oneof(
      {
        weight: 5,
        arbitrary: fc
          .tuple(
            fc.nat(),
            fc.nat(),
            fc.constantFrom<Side>('yes', 'no'),
            fc.constantFrom<'buy' | 'sell'>('buy', 'sell'),
            shares,
            level,
            fc.boolean(),
          )
          .map(
            ([who, market, outcome, action, size, at, keyed]) =>
              new PlaceLimitCmd(who, market, outcome, action, size, at, keyed),
          ),
      },
      { weight: 2, arbitrary: fc.nat().map((pick) => new CancelLimitCmd(pick)) },
    ),
  ],
};

/** Why the limit orders are not in the run, or `null` when the engine behind them is live: a stub throws a plain error. */
export async function limitOrdersNotLive(): Promise<string | null> {
  let mod: LimitOrders;
  try {
    mod = await load();
  } catch {
    return 'the module is not there';
  }
  try {
    // A market that is not there: a live engine refuses it (not_found) before it writes anything.
    await mod.placeLimitOrder({
      accountId: randomUUID(),
      marketId: randomUUID(),
      outcome: 'yes',
      side: 'buy',
      sharesMicro: 1_000_000n,
      limitLevel: 50,
      idempotencyKey: null,
      via: null,
    });
    return 'it placed an order on a market that is not there';
  } catch (error) {
    return error instanceof Error && !('code' in error) && /not live/i.test(error.message)
      ? 'placeLimitOrder is a stub (the contract is there, the engine is not)'
      : null;
  }
}
