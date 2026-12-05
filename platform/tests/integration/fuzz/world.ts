import { eq, sql } from 'drizzle-orm';
import { accounts, ledgerEntries, markets, orders, outcomes, positions, settings, type Account } from '@/db/schema';
import { unitsToMicro } from '@/lib/money';
import { createMarket, treasuryAccount } from '@/server/engine';
import { reconcileBalances } from '@/server/ledger';
import { getMaker } from '@/server/makers';
import { checkMoney } from '@/server/money-check';
import { CREATOR_FEE_SHARE_BPS_KEY, TRADE_FEE_BPS_KEY } from '@/server/settings';
import { isFadeForm } from '@/lib/book-fade-params';
import { cost as lmsrCost, prices as lmsrPrices } from '@/lib/lmsr';
import { decodeFade, isFadeForm } from '@/lib/book-fade-params';
import { db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from '../helpers';
import { COLLATERAL_UNITS, GRANT_UNITS, makerOf, Model, stateOf, type MMarket } from './model';
import { featureHoldsInMaker, featureInvariants, featureMarketsWithOrders, featureTables } from './features';

/**
 * The world the fuzz runs in: a real database with a few traders, two admins, the treasury and some markets, and the
 * model of what it should hold (`model.ts`). After every step it is read back whole (`snapshot`) and held against the
 * model and against the rules of `MONEY.md` that need no model at all (`invariants`). Cited as "MONEY n" for the numbered
 * rules of "What must hold" and "invariant n" for the numbered invariants of `AGENTS.md`.
 */

/** What a run is set up with: the admin settings, and the maker of each market the run opens with. */
export interface RunConfig {
  feeBps: number;
  shareBps: number;
  /** One entry for each market the run opens with: a registered maker type. */
  makers: string[];
  /**
   * The gradual fade of the book maker with no hold (#219, owner Dec 5): a resting order's depth pulls a quarter of the
   * maker's quotes per step at once, and its cancel or fill re-quotes them. Absent: the default rule, whose 12-hour hold
   * the fuzz never waits out.
   */
  fade?: boolean;
}

/** The setting the fade scenario writes (`server/book-fade.ts` `BOOK_FADE_RULE_KEY`): the default rule with no hold. */
const FADE_RULE_KEY = 'book_fade_rule';
const FADE_NO_HOLD = { bandTicks: 99, outPct: 125, inPct: 75, holdSeconds: 0 };

export const DAY_MS = 86_400_000;

/**
 * Whether the first layer of a faded book holds only levels of the book it opened with, each at most once, posted or
 * pulled (a re-anchor retires some, so fewer is fine): the stored integers are never recomputed (#219). After a
 * consolidation it is the frozen inventory instead.
 */
function keepsOpeningLevels(opening: string, now: string, b: number): boolean {
  const first = decodeFade(opening, b).layers[0];
  const later = decodeFade(now, b).layers[0];
  // A consolidation (7.1) folded the inventory into a frozen layer 0: one filled level a side at most, offering nothing.
  if (later.frozen) return later.up.length <= 1 && later.down.length === 0 && later.shelf.up.length === 0;
  for (const side of ['up', 'down'] as const) {
    const left = new Map<string, number>();
    for (const l of first[side]) left.set(`${l.size}:${l.cost}`, (left.get(`${l.size}:${l.cost}`) ?? 0) + 1);
    for (const l of [...later[side], ...later.shelf[side]]) {
      const n = left.get(`${l.size}:${l.cost}`) ?? 0;
      if (n === 0) return false;
      left.set(`${l.size}:${l.cost}`, n - 1);
    }
  }
  return true;
}

export class World {
  model = new Model();
  readonly log: string[] = [];
  readonly traders: { name: string; id: string }[] = [];
  readonly admins: { name: string; id: string; account: Account }[] = [];
  treasuryId = '';
  readonly names = new Map<string, string>();
  readonly ids = new Map<string, string>();
  readonly outcomeNames = new Map<string, string>();
  private challenges = 0;
  private keys = 0;
  private marketCount = 0;
  /** Counts for the report at the end of a run. */
  readonly counts = new Map<string, number>();
  /** Milliseconds by phase, for the report: where the time of a run goes. */
  readonly timings = new Map<string, number>();

  constructor(readonly config: RunConfig) {}

  static async create(config: RunConfig): Promise<World> {
    const started = performance.now();
    await resetDatabase();
    const w = new World(config);
    await db
      .insert(settings)
      .values([
        { key: TRADE_FEE_BPS_KEY, value: config.feeBps },
        { key: CREATOR_FEE_SHARE_BPS_KEY, value: config.shareBps },
        ...(config.fade ? [{ key: FADE_RULE_KEY, value: FADE_NO_HOLD }] : []),
      ])
      .onConflictDoUpdate({ target: settings.key, set: { value: sql`excluded.value` } });
    w.model.feeBps = config.feeBps;
    w.model.nextShareBps = config.shareBps;
    for (const [i, units] of GRANT_UNITS.entries()) {
      const account = await makeTrader(`t${i}`, unitsToMicro(units));
      w.register(`t${i}`, account.id);
      w.traders.push({ name: `t${i}`, id: account.id });
      w.model.balance.set(`t${i}`, unitsToMicro(units));
      w.model.initialTotal += unitsToMicro(units);
    }
    for (const i of [0, 1]) {
      // Admins hold nothing and trade nothing (#335): they void markets and pause them.
      const admin = await makeTrader(`a${i}`, 0n);
      await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.id));
      w.register(`a${i}`, admin.id);
      w.admins.push({ name: `a${i}`, id: admin.id, account: { ...admin, isAdmin: true } });
      w.model.balance.set(`a${i}`, 0n);
    }
    // Made now, so that a void or a resolution that needs it does not add an account to the snapshot.
    w.treasuryId = (await treasuryAccount(db)).id;
    w.register('treasury', w.treasuryId);
    w.model.balance.set('treasury', 0n);
    await makeVerifier();
    for (const [i, maker] of config.makers.entries()) {
      const m = await w.openMarket(i % w.traders.length, maker, COLLATERAL_UNITS);
      w.model.markets.push(m);
      w.model.balance.set(`maker:${m.name}`, m.collateral);
      w.model.add(m.creator, -m.collateral);
    }
    w.timings.set('setup', performance.now() - started);
    return w;
  }

  /** A key for an idempotent order, new in this run. */
  nextKey(): string {
    return `k${(this.keys += 1)}`;
  }

  register(name: string, id: string): void {
    this.names.set(id, name);
    this.ids.set(name, id);
  }

  count(what: string): void {
    this.counts.set(what, (this.counts.get(what) ?? 0) + 1);
  }

  /**
   * What the fade of the book did in this run, for the report and the floor of the fade scenario: its events by kind
   * (`fade out`, `fade in`, ...) and `fade partial` for every pull that left part of a side quoted. Nothing in a build
   * without the fade's table.
   */
  async countFades(): Promise<void> {
    let rows: { kind: string; levels: unknown }[];
    try {
      rows = (await db.execute(sql`select kind, levels from book_fade_events`)).rows as typeof rows;
    } catch {
      return;
    }
    for (const row of rows) {
      this.count(`fade ${row.kind}`);
      // A pull of less than a whole step range: on some side, the levels pulled are of fewer than the four ranks a
      // whole side has (`lib/book-fade.ts` `stepRank`, by the level's lower whole percent mod 4).
      const levels = Array.isArray(row.levels) ? (row.levels as { side: string; lo: number }[]) : [];
      const ranks = new Map<string, Set<number>>();
      for (const l of levels) ranks.set(l.side, (ranks.get(l.side) ?? new Set()).add(((l.lo % 4) + 4) % 4));
      if (row.kind === 'out' && [...ranks.values()].some((r) => r.size < 4)) this.count('fade partial');
    }
  }

  id(name: string): string {
    const id = this.ids.get(name);
    if (!id) throw new Error(`the fuzz world has no account ${name}`);
    return id;
  }

  /**
   * Opens a market as trader `creator` pays for it, and names its accounts. Throws what `createMarket` throws: the
   * caller decides whether that was right (a poor creator, a banned one) and puts the market into a model.
   */
  async openMarket(creator: number, maker: string, collateralUnits: number): Promise<MMarket> {
    const verifier = await makeVerifier();
    const challenge = await makeChallenge(`c${(this.challenges += 1)}`, verifier.id);
    const collateral = unitsToMicro(collateralUnits);
    const made = await createMarket(
      {
        challengeId: challenge.id,
        verifierId: verifier.id,
        creatorId: this.traders[creator].id,
        dueAt: new Date(Date.now() + 30 * DAY_MS),
        collateralMicro: collateral,
        maker,
      },
      db,
    );
    const [row] = await db.select().from(markets).where(eq(markets.id, made.marketId));
    const name = `m${this.marketCount++}`;
    const m: MMarket = {
      name,
      id: made.marketId,
      yesId: made.outcomeIds[0],
      noId: made.outcomeIds[1],
      makerAccountId: row.makerAccountId,
      maker,
      b: row.b,
      params: (row as { makerParams?: string | null }).makerParams ?? null,
      creator: `t${creator}`,
      collateral,
      shareBps: row.creatorFeeShareBps,
      status: 'open',
      paused: false,
      yes: 0n,
      no: 0n,
      pot: 0n,
      held: new Map(),
      orders: [],
      opaque: false,
    };
    this.register(`maker:${name}`, m.makerAccountId);
    this.outcomeNames.set(m.yesId, `${name}.yes`);
    this.outcomeNames.set(m.noId, `${name}.no`);
    return m;
  }

  // -------------------------------------------------------------------------
  // reading the database back
  // -------------------------------------------------------------------------

  /** Every balance, position, share count and market, by name. */
  async snapshot(): Promise<Snapshot> {
    const [accountRows, positionRows, outcomeRows, marketRows] = await Promise.all([
      db.select({ id: accounts.id, balance: accounts.balanceMicro }).from(accounts),
      db.select().from(positions),
      db.select().from(outcomes),
      db.select().from(markets),
    ]);
    const snap: Snapshot = { values: new Map(), markets: new Map(), unnamed: [] };
    for (const a of accountRows) {
      const name = this.names.get(a.id);
      if (name) snap.values.set(`bal:${name}`, a.balance);
      else snap.unnamed.push(`account ${a.id} holding ${a.balance}`);
    }
    for (const p of positionRows) {
      const outcome = this.outcomeNames.get(p.outcomeId);
      const holder = this.names.get(p.accountId);
      if (p.sharesMicro !== 0n) snap.values.set(`pos:${holder}:${outcome}`, p.sharesMicro);
    }
    for (const o of outcomeRows) snap.values.set(`sh:${this.outcomeNames.get(o.id)}`, o.sharesMicro);
    for (const row of marketRows) {
      const name = this.model.markets.find((m) => m.id === row.id)?.name;
      if (!name) {
        snap.unnamed.push(`market ${row.id}`);
        continue;
      }
      snap.values.set(`pot:${name}`, row.feePotMicro);
      snap.markets.set(name, {
        status: row.status,
        paused: row.pausedAt !== null,
        b: row.b,
        maker: row.maker,
        params: (row as { makerParams?: string | null }).makerParams ?? null,
        collateral: row.collateralMicro,
        shareBps: row.creatorFeeShareBps,
        headline: row.headline,
        orderCount: row.orderCount,
      });
    }
    return snap;
  }

  /**
   * Reads the model back from the database: for what the model cannot predict (a market with resting orders). The rules
   * and the invariants still hold the result; only the expectation of who got what is taken from the database.
   */
  async resync(model: Model): Promise<void> {
    const snap = await this.snapshot();
    for (const [key, value] of snap.values) {
      if (key.startsWith('bal:')) model.balance.set(key.slice(4), value);
    }
    const rows = await db.select().from(orders);
    const withOrders = await featureMarketsWithOrders();
    for (const m of model.markets) {
      const row = snap.markets.get(m.name);
      m.yes = snap.values.get(`sh:${m.name}.yes`) ?? 0n;
      m.no = snap.values.get(`sh:${m.name}.no`) ?? 0n;
      m.pot = snap.values.get(`pot:${m.name}`) ?? 0n;
      if (row) {
        m.status = row.status as MMarket['status'];
        m.paused = row.paused;
        // The fade (MONEY.md 12) keeps the book's state in `maker_params`: an order near the price may change it, and the
        // model prices from what is stored. `b` stays frozen (invariant 4); the fade's own tests hold the rest.
        if (m.maker === 'book' && isFadeForm(row.params)) m.params = row.params;
      }
      m.held = new Map();
      for (const [key, value] of snap.values) {
        const [kind, holder, outcome] = key.split(':');
        if (kind !== 'pos' || !outcome.startsWith(`${m.name}.`)) continue;
        const held = m.held.get(holder) ?? { yes: 0n, no: 0n };
        held[outcome.endsWith('.yes') ? 'yes' : 'no'] = value;
        m.held.set(holder, held);
      }
      m.orders = rows
        .filter((o) => o.marketId === m.id)
        .map((o) => ({
          id: o.id,
          trader: this.names.get(o.accountId) ?? o.accountId,
          side: o.outcomeId === m.yesId ? 'yes' : 'no',
          shares: o.sharesMicro,
          cost: o.costMicro,
          fee: o.feeMicro,
          redeemed: o.redeemedMicro,
        }));
      if (withOrders.has(m.id)) m.opaque = true;
    }
    model.stale = false;
  }

  /** A fingerprint of every table an operation of the engine writes: a refused operation must not change it. */
  async fingerprint(): Promise<string> {
    const tables = ['accounts', 'ledger_entries', 'orders', 'positions', 'outcomes', 'markets', ...featureTables()];
    const parts = tables.map(
      (t) =>
        sql`select ${t} as t, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from ${sql.raw(`"${t}"`)} x`,
    );
    const rows = await db.execute<{ t: string; h: string }>(sql.join(parts, sql` union all `));
    return rows.rows.map((r) => `${r.t}=${r.h}`).join(' ');
  }

  /** What the model says the snapshot holds, against what it holds: every difference, by name. */
  differences(snap: Snapshot): string[] {
    const model = this.model;
    const expected = new Map<string, bigint>();
    for (const [name, balance] of model.balance) expected.set(`bal:${name}`, balance);
    for (const m of model.markets) {
      expected.set(`pot:${m.name}`, m.pot);
      expected.set(`sh:${m.name}.yes`, m.yes);
      expected.set(`sh:${m.name}.no`, m.no);
      for (const [trader, held] of m.held) {
        if (held.yes !== 0n) expected.set(`pos:${trader}:${m.name}.yes`, held.yes);
        if (held.no !== 0n) expected.set(`pos:${trader}:${m.name}.no`, held.no);
      }
    }
    const out: string[] = [];
    for (const key of new Set([...expected.keys(), ...snap.values.keys()])) {
      const want = expected.get(key) ?? 0n;
      const got = snap.values.get(key) ?? 0n;
      if (want !== got) out.push(`${key}: the model says ${want}, the database has ${got} (off by ${got - want})`);
    }
    for (const m of model.markets) {
      const row = snap.markets.get(m.name);
      if (!row) {
        out.push(`${m.name}: the market is missing`);
        continue;
      }
      if (row.status !== m.status) out.push(`${m.name}: status is ${row.status}, the model says ${m.status}`);
      if (row.paused !== m.paused && m.status === 'open') {
        out.push(`${m.name}: paused is ${row.paused}, the model says ${m.paused}`);
      }
      // Invariant 4: `b` never changes, and nor does what the maker froze or the share the market opened with.
      if (row.b !== m.b) out.push(`invariant 4: ${m.name}: b is ${row.b}, it opened with ${m.b}`);
      if (row.maker !== m.maker) out.push(`${m.name}: its maker is ${row.maker}, it opened with ${m.maker}`);
      // A book whose maker pulled quotes keeps the fade's state in its parameters (#219, `lib/book-fade-params.ts`): what
      // stays frozen then is the levels it opened with, each still held once by the first layer, posted or pulled.
      const faded = m.maker === 'book' && row.params !== m.params && isFadeForm(row.params) && m.params !== null;
      if (faded ? !keepsOpeningLevels(m.params!, row.params!, m.b) : row.params !== m.params)
        out.push(`invariant 4: ${m.name}: its frozen parameters changed`);
      if (row.collateral !== m.collateral) out.push(`${m.name}: its collateral changed`);
      if (row.shareBps !== m.shareBps) out.push(`${m.name}: its creator's fee share changed`);
    }
    for (const what of snap.unnamed) out.push(`something the model does not know: ${what}`);
    return out;
  }

  // -------------------------------------------------------------------------
  // what must hold, with no model
  // -------------------------------------------------------------------------

  /** The rules of `MONEY.md` ("What must hold") and `AGENTS.md`, read from the database alone. */
  async invariants(snap: Snapshot): Promise<string[]> {
    const out: string[] = [];
    const total = [...snap.values].filter(([k]) => k.startsWith('bal:')).reduce((sum, [, v]) => sum + v, 0n);
    const initial = this.model.initialTotal;
    if (total !== initial) {
      out.push(`invariant 11 / MONEY rule 1: the balances add up to ${total}, the platform was granted ${initial}`);
    }
    // Rule 3: no balance below 0 but the treasury's, and no position or share count below 0.
    for (const [key, value] of snap.values) {
      if (value >= 0n) continue;
      if (key === 'bal:treasury') continue;
      out.push(`MONEY rule 3: ${key} is ${value}, below 0`);
    }

    const [ledger, drift, perMarket, fees, redeems, counts, ended, pairs, money] = await Promise.all([
      db.select({ total: sql<string>`coalesce(sum(${ledgerEntries.deltaMicro}), 0)` }).from(ledgerEntries),
      reconcileBalances(db),
      db.execute<{ market_id: string; sum: string }>(sql`
        select market_id, sum(delta_micro) as sum from ledger_entries
        where market_id is not null group by market_id having sum(delta_micro) <> 0`),
      db.execute<{ id: string; fee: string; ledger: string }>(sql`
        select o.id, o.fee_micro as fee, coalesce(sum(l.delta_micro), 0) as ledger
        from orders o left join ledger_entries l
          on l.order_id = o.id and l.reason = 'fee' and l.account_id = o.account_id
        group by o.id having o.fee_micro <> -coalesce(sum(l.delta_micro), 0)`),
      db.execute<{ id: string; redeemed: string; ledger: string }>(sql`
        select o.id, o.redeemed_micro as redeemed, coalesce(sum(l.delta_micro), 0) as ledger
        from orders o left join ledger_entries l
          on l.order_id = o.id and l.reason = 'redeem' and l.account_id = o.account_id
        group by o.id having o.redeemed_micro <> coalesce(sum(l.delta_micro), 0)`),
      db.execute<{ id: string; shares: string; expected: string; positions: string; status: string }>(sql`
        select oc.id, oc.shares_micro as shares, m.status,
          (select coalesce(sum(x.shares_micro), 0) from orders x where x.outcome_id = oc.id)
            - (select coalesce(sum(x.redeemed_micro), 0) from orders x where x.market_id = oc.market_id) as expected,
          (select coalesce(sum(p.shares_micro), 0) from positions p where p.outcome_id = oc.id) as positions
        from outcomes oc join markets m on m.id = oc.market_id`),
      db.execute<{ outcome_id: string }>(sql`
        select p.outcome_id from positions p
          join outcomes oc on oc.id = p.outcome_id join markets m on m.id = oc.market_id
        where m.status <> 'open' and p.shares_micro <> 0`),
      db.execute<{ account_id: string; market_id: string }>(sql`
        select p1.account_id, o1.market_id from positions p1
          join outcomes o1 on o1.id = p1.outcome_id and o1.ordinal = 0
          join outcomes o2 on o2.market_id = o1.market_id and o2.ordinal = 1
          join positions p2 on p2.outcome_id = o2.id and p2.account_id = p1.account_id
        where p1.shares_micro > 0 and p2.shares_micro > 0`),
      checkMoney(db),
    ]);
    if (BigInt(ledger[0].total) !== initial) {
      out.push(`MONEY rule 1: the ledger adds up to ${ledger[0].total}, the platform was granted ${initial}`);
    }
    for (const d of drift) {
      out.push(
        `MONEY rule 1: ${this.names.get(d.accountId)} holds ${d.cached} but its ledger rows add up to ${d.ledger}`,
      );
    }
    for (const r of perMarket.rows) {
      out.push(`MONEY rule 2: the ledger rows of ${this.marketName(r.market_id)} add up to ${r.sum}, not 0`);
    }
    for (const r of fees.rows)
      out.push(`MONEY rule 4: order ${r.id} says its fee is ${r.fee}, its fee rows took ${-BigInt(r.ledger)}`);
    for (const r of redeems.rows) {
      out.push(`MONEY rule 8: order ${r.id} says it redeemed ${r.redeemed}, its redeem rows paid ${r.ledger}`);
    }
    for (const r of counts.rows) {
      const name = this.outcomeNames.get(r.id);
      if (BigInt(r.shares) !== BigInt(r.expected)) {
        out.push(`MONEY rule 8: ${name} has ${r.shares} shares, its orders less the pairs redeemed make ${r.expected}`);
      }
      // Rule 4: each outcome's positions add up to its shares, while the market is open (it has none once it ended).
      if (r.status === 'open' && BigInt(r.positions) !== BigInt(r.shares)) {
        out.push(`MONEY rule 4: the positions in ${name} add up to ${r.positions}, but it has ${r.shares} shares`);
      }
    }
    for (const r of ended.rows)
      out.push(`MONEY rule 5: a position is left in an ended market (${this.outcomeNames.get(r.outcome_id)})`);
    for (const r of pairs.rows) {
      out.push(
        `MONEY rule 8: ${this.names.get(r.account_id)} holds a YES and a NO of ${this.marketName(r.market_id)} together`,
      );
    }
    for (const problem of money.problems) out.push(`money:check: ${problem}`);

    for (const m of this.model.markets) out.push(...(await this.marketInvariants(m, snap)));
    out.push(...(await featureInvariants(this, snap)));
    return out;
  }

  private marketName(id: string): string {
    return this.model.markets.find((m) => m.id === id)?.name ?? id;
  }

  /** The rules of one market's money: what its maker holds (rule 4 and 5), and its price. */
  private async marketInvariants(m: MMarket, snap: Snapshot): Promise<string[]> {
    const out: string[] = [];
    const makerBalance = snap.values.get(`bal:maker:${m.name}`) ?? 0n;
    const pot = snap.values.get(`pot:${m.name}`) ?? 0n;
    const row = snap.markets.get(m.name);
    if (m.status !== 'open') {
      // Rule 5: an ended market's pool and fee pot are 0.
      if (makerBalance !== 0n) out.push(`MONEY rule 5: ${m.name} has ended and its maker still holds ${makerBalance}`);
      if (pot !== 0n) out.push(`MONEY rule 5: ${m.name} has ended and its fee pot still holds ${pot}`);
      return out;
    }
    const held = await featureHoldsInMaker(m.id);
    // Rule 4: the maker holds its pool, the fee pot and what a feature holds for open orders, and nothing else.
    const pool = makerBalance - pot - held;
    if (pot > makerBalance)
      out.push(`MONEY rule 4: the fee pot of ${m.name} (${pot}) is more than its maker holds (${makerBalance})`);
    const orders = BigInt(row?.orderCount ?? 0);
    const yes = snap.values.get(`sh:${m.name}.yes`) ?? 0n;
    const no = snap.values.get(`sh:${m.name}.no`) ?? 0n;
    // Rule 4: the pool covers the larger outcome (invariant 11: every payout is covered by what is locked in its market).
    if (pool < (yes > no ? yes : no)) {
      out.push(
        `invariant 11 / MONEY rule 4: the pool of ${m.name} is ${pool}, less than its larger outcome's ${yes > no ? yes : no} shares`,
      );
    }
    const maker = getMaker(m.maker);
    const value = maker.valueMicro(stateOf(m));
    const slack = Number(pool) - value;
    // Rule 4: the pool is the maker's value plus dust, from 0 to one micro-unit for each order and one more.
    if (slack < -0.001 || slack > Number(orders) + 1 + 0.001) {
      out.push(
        `MONEY rule 4: the pool of ${m.name} is ${pool}, its ${m.maker} maker values the state at ${value} (${orders} orders)`,
      );
    }
    const index = [Number(yes), Number(no)];
    // The price the pages show is the reference price (`lib/reference-price.ts`): the maker's, exactly, until real orders
    // rest in the market, and then moved toward their mid by their weight, never further than the band of their depth.
    const resting = await openRestingOrders(m.id);
    const tolerance = resting > 0 ? 0.02 : 1e-9;
    if (m.maker === 'lmsr' || m.maker === 'book') {
      // The LMSR's curve is the one both show (the book's price between level boundaries is the curve's), and the pool
      // is at least what the LMSR would hold: for the LMSR itself by its rounding up, for the book by the bridge lemma
      // (`specs/market-maker.md` 3.2: the chord of a convex function lies on or above it).
      const reference = lmsrCost(index, m.b);
      if (Number(pool) < reference - 0.001) {
        out.push(
          `MONEY rule 4 (bridge): the pool of ${m.name} is ${pool}, below the LMSR's cost ${reference} for its state`,
        );
      }
      const curve = lmsrPrices(index, m.b)[0];
      if (row?.headline != null && Math.abs(row.headline - curve) > tolerance) {
        out.push(`the displayed price of ${m.name} is ${row.headline}, off the LMSR curve's ${curve}`);
      }
    }
    if (row?.headline != null && Math.abs(row.headline - makerOf(m).yesPrice(stateOf(m))) > tolerance) {
      out.push(
        `the displayed price of ${m.name} is ${row.headline}, its maker says ${makerOf(m).yesPrice(stateOf(m))}`,
      );
    }
    return out;
  }
}

/** The open limit orders of a market; 0 in a build that has none. */
async function openRestingOrders(marketId: string): Promise<number> {
  try {
    const r = await db.execute<{ n: string }>(
      sql`select count(*)::text as n from resting_orders where market_id = ${marketId} and status = 'open'`,
    );
    return Number(r.rows[0]?.n ?? 0);
  } catch {
    return 0;
  }
}

export interface MarketRow {
  status: string;
  paused: boolean;
  b: number;
  maker: string;
  params: string | null;
  collateral: bigint;
  shareBps: number;
  headline: number | null;
  orderCount: number;
}

export interface Snapshot {
  values: Map<string, bigint>;
  markets: Map<string, MarketRow>;
  unnamed: string[];
}
