import { eq, sql } from 'drizzle-orm';
import fc from 'fast-check';
import { expect } from 'vitest';
import { accounts, ledgerEntries, markets, orders, outcomes, positions, settings, type Account } from '@/db/schema';
import { banAccount, liftBan } from '@/server/bans';
import { marketCollateralMicro, quote, resolve, trade, treasuryAccount } from '@/server/engine';
import { voidIt } from '@/server/market-admin';
import { checkMoney } from '@/server/money-check';
import { sendTransfer } from '@/server/transfers';
import { TRANSFER_DAILY_MAX_MICRO, TRANSFER_MIN_MICRO } from '@/lib/transfer-limits';
import { unitsToMicro } from '@/lib/money';
import { CREATOR_FEE_SHARE_BPS_KEY, DEFAULT_MARKET_MAKER_KEY, TRADE_FEE_BPS_KEY } from '@/server/settings';
import { db, makeMarket, makeTrader, resetDatabase, totalBalance } from './helpers';

/**
 * A model of the platform's money for the property tests of issue #363 (`MONEY.md`): a few traders, two admins and
 * some markets, a random sequence of what people do (buy, sell, resolve, void, send money, get banned, open a market),
 * and after every step two kinds of check.
 *
 * - **What this step may change.** Each step says exactly which balances, positions and share counts it moves, from a
 *   model written here and not read from the engine: a trade moves its cost between the trader and the maker, a
 *   resolution pays 1 per winning share, a void gives back each account's net stake. Nothing else may change, and a
 *   refused step changes nothing.
 * - **What always holds.** The sum of every balance is what was granted, the ledger agrees, and `checkMoney` (the
 *   check behind `npm run money:check`) finds nothing.
 *
 * The sequence uses no clock and no randomness of its own, so the same sequence on a fresh database must give the
 * same balances.
 *
 * It runs for any market maker and any fee (issue #408): a `SimConfig` sets the default maker, the trade fee and the
 * creator's share of it as an admin would, before the markets open. The model of the fee is written here, in its own
 * arithmetic: a trade pays `ceil(bps * min(cash, shares - cash) / 10000)` on top of its cost, into the market's pot
 * (the maker's balance holds it, `pot:<market>` counts it), a resolution pays the creator `remainder + used + share`
 * and the treasury the rest of the pot, a void gives every account its cost and fee back.
 */

/** What the admins have set: the maker a market opens with, the trade fee and the creator's share, in basis points. */
export interface SimConfig {
  /** A registered maker type; the platform's default when absent. */
  maker?: string;
  feeBps: number;
  shareBps: number;
}
export const NO_FEE: SimConfig = { feeBps: 0, shareBps: 0 };

export const MAX = 10n ** 15n;
const GRANT_UNITS = [1000, 1000, 400, 150];
/** The first account is the market's creator for the first market, and so on. */
const FIRST_MARKETS = 3;

export type Side = 'yes' | 'no';
export type Op =
  /** `'afford'`: as many shares as the account's balance pays for, cost and fee: whatever the maker's prices are. */
  | { kind: 'buy'; who: number; market: number; side: Side; shares: number | 'afford' }
  /** Sells part of the `pick`-th position held (or, when none is, one micro-share it does not hold). */
  | { kind: 'sell'; pick: number; percent: number }
  /** Buys the other side of the `pick`-th position held, `percent` of its size: a redeem, whole or part of it (#218). */
  | { kind: 'close'; pick: number; percent: number }
  | { kind: 'resolve'; market: number; verdict: Side }
  | { kind: 'void'; market: number; accept: boolean }
  | { kind: 'transfer'; from: number; to: number; amount: number }
  | { kind: 'ban'; who: number }
  | { kind: 'unban'; who: number }
  | { kind: 'open'; who: number };

const who = fc.nat({ max: GRANT_UNITS.length - 1 });
const market = fc.nat({ max: 5 });
const side = fc.constantFrom<Side>('yes', 'no');

/** Micro-shares: mostly small and middling, now and then dust or more than the account can pay. */
const sharesArb = fc.oneof(
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 3_000 }) },
  { weight: 4, arbitrary: fc.integer({ min: 1_000, max: 5_000_000 }) },
  { weight: 3, arbitrary: fc.integer({ min: 1_000_000, max: 120_000_000 }) },
  { weight: 1, arbitrary: fc.integer({ min: 100_000_000, max: 1_500_000_000 }) },
);

const buyArb = fc.record({ kind: fc.constant('buy' as const), who, market, side, shares: sharesArb });

export const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 10, arbitrary: buyArb },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('sell' as const),
      pick: fc.nat(),
      percent: fc.integer({ min: 1, max: 120 }),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant('close' as const),
      pick: fc.nat(),
      percent: fc.integer({ min: 1, max: 150 }),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('resolve' as const), market, verdict: side }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('void' as const), market, accept: fc.boolean() }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('transfer' as const),
      from: who,
      to: who,
      amount: fc.integer({ min: 5_000, max: 60_000_000 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('ban' as const), who }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('unban' as const), who }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('open' as const), who }) },
);

/**
 * A void that needs the treasury. The poorest trader (t3) buys 100 YES in the first market, t1 pushes the price up,
 * t3 sells at a gain and puts all it has into the second market (as many shares as it can pay for, in two orders, so
 * that it is the
 * same for every maker, whatever its prices). Voiding the first market gives every account its net
 * stake back, and t3 owes its gain, which it no longer holds: refused until the admin accepts a shortfall.
 */
export const VOID_SHORTFALL: Op[] = [
  { kind: 'buy', who: 3, market: 0, side: 'yes', shares: 100_000_000 },
  { kind: 'buy', who: 1, market: 0, side: 'yes', shares: 100_000_000 },
  { kind: 'buy', who: 1, market: 0, side: 'yes', shares: 100_000_000 },
  { kind: 'buy', who: 1, market: 0, side: 'yes', shares: 100_000_000 },
  // The positions held, in order: t1's, then t3's.
  { kind: 'sell', pick: 1, percent: 100 },
  { kind: 'buy', who: 3, market: 1, side: 'no', shares: 'afford' },
  { kind: 'buy', who: 3, market: 1, side: 'no', shares: 'afford' },
  { kind: 'void', market: 0, accept: false },
  { kind: 'void', market: 0, accept: true },
];

/** A few buys first, so that most sequences have holders when a market ends, then anything. */
export const opsArb = fc
  .tuple(fc.array(buyArb, { minLength: 3, maxLength: 6 }), fc.array(opArb, { minLength: 4, maxLength: 24 }))
  .map(([warmUp, ops]): Op[] => [...warmUp, ...ops]);

/**
 * Pairs are redeemed (issue #218). t0 holds YES in the first market and buys NO: part of its YES, then all of it and
 * more. t1 and t3 buy YES and NO in the second market and are paid for the pairs. The first market is then voided,
 * the second resolved: an account that redeemed gets back what it paid net, and is paid for what it still holds.
 */
export const REDEEM_PAIRS: Op[] = [
  { kind: 'buy', who: 0, market: 0, side: 'yes', shares: 80_000_000 },
  { kind: 'buy', who: 2, market: 0, side: 'no', shares: 30_000_000 },
  { kind: 'buy', who: 0, market: 0, side: 'no', shares: 30_000_000 },
  { kind: 'buy', who: 0, market: 0, side: 'no', shares: 70_000_000 },
  { kind: 'buy', who: 1, market: 1, side: 'yes', shares: 50_000_000 },
  { kind: 'buy', who: 1, market: 1, side: 'no', shares: 20_000_000 },
  { kind: 'buy', who: 3, market: 1, side: 'yes', shares: 140_000_000 },
  { kind: 'buy', who: 3, market: 1, side: 'no', shares: 140_000_000 },
  { kind: 'void', market: 0, accept: true },
  { kind: 'resolve', market: 1, verdict: 'no' },
];

/**
 * Two markets end, one YES and one NO, with holders of both outcomes: every winning share pays 1, the losing ones
 * nothing, and the rest goes to the creator.
 */
export const RESOLVE_BOTH: Op[] = [
  { kind: 'buy', who: 0, market: 0, side: 'yes', shares: 60_000_000 },
  { kind: 'buy', who: 1, market: 0, side: 'no', shares: 25_000_000 },
  { kind: 'buy', who: 2, market: 0, side: 'yes', shares: 5_000_000 },
  { kind: 'buy', who: 3, market: 1, side: 'no', shares: 40_000_000 },
  { kind: 'buy', who: 0, market: 1, side: 'yes', shares: 10_000_000 },
  { kind: 'sell', pick: 0, percent: 40 },
  { kind: 'resolve', market: 0, verdict: 'yes' },
  { kind: 'resolve', market: 1, verdict: 'no' },
  { kind: 'resolve', market: 1, verdict: 'yes' },
  { kind: 'buy', who: 2, market: 0, side: 'yes', shares: 1_000_000 },
];

interface SimMarket {
  id: string;
  name: string;
  yes: string;
  no: string;
  makerId: string;
  creator: number;
  collateralMicro: bigint;
}

/** Every balance, position and share count by name, and every market's status. */
interface Snap {
  values: Map<string, bigint>;
  status: Map<string, string>;
}

type Changes = Record<string, bigint>;

/** What differs between two snapshots, by name: the later value less the earlier, a missing one counting 0. */
function changes(before: Snap, after: Snap): Changes {
  const out: Changes = {};
  for (const key of new Set([...before.values.keys(), ...after.values.keys()])) {
    const delta = (after.values.get(key) ?? 0n) - (before.values.get(key) ?? 0n);
    if (delta !== 0n) out[key] = delta;
  }
  return out;
}

function add(into: Changes, key: string, delta: bigint): void {
  const sum = (into[key] ?? 0n) + delta;
  if (sum === 0n) delete into[key];
  else into[key] = sum;
}

const max0 = (x: bigint): bigint => (x > 0n ? x : 0n);

export class Sim {
  readonly traders: Account[] = [];
  config: SimConfig = NO_FEE;
  readonly admins: Account[] = [];
  readonly markets: SimMarket[] = [];
  /** What each trader was granted (`grant` rows): transfers may only move what is earned beyond it. */
  readonly grants: bigint[] = [];
  /** What each trader sent in transfers, all of it within the last 24 hours. */
  readonly sent: bigint[] = [];
  readonly banned = new Set<number>();
  /** The pairs each trader redeemed in each market, by `<market>|<trader>`, from the model of each trade. */
  private readonly redeemed = new Map<string, bigint>();
  /** Everything that entered: the sum of the grants. The balances must always add up to it. */
  granted = 0n;
  readonly log: string[] = [];
  private readonly names = new Map<string, string>();
  private readonly outcomeNames = new Map<string, string>();
  private readonly marketNames = new Map<string, string>();
  private treasuryId = '';
  /** Challenges made so far, refused markets included: a challenge's slug is never used twice. */
  private challenges = 0;

  /** A fresh database with the traders and admins, and the first markets. */
  static async create(config: SimConfig = NO_FEE): Promise<Sim> {
    await resetDatabase();
    const sim = new Sim();
    sim.config = config;
    // The settings first, as an admin would have set them before the markets open.
    await db
      .insert(settings)
      .values([
        { key: TRADE_FEE_BPS_KEY, value: config.feeBps },
        { key: CREATOR_FEE_SHARE_BPS_KEY, value: config.shareBps },
        ...(config.maker ? [{ key: DEFAULT_MARKET_MAKER_KEY, value: config.maker }] : []),
      ])
      .onConflictDoUpdate({ target: settings.key, set: { value: sql`excluded.value` } });
    for (const [i, units] of GRANT_UNITS.entries()) {
      const grant = unitsToMicro(units);
      const trader = await makeTrader(`t${i}`, grant);
      sim.traders.push(trader);
      sim.grants.push(grant);
      sim.sent.push(0n);
      sim.granted += grant;
      sim.names.set(trader.id, `t${i}`);
    }
    for (const i of [0, 1]) {
      // Admins hold nothing and trade nothing: they void markets and ban accounts.
      const admin = await makeTrader(`a${i}`, 0n);
      await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.id));
      sim.admins.push(admin);
      sim.names.set(admin.id, `a${i}`);
    }
    // Made now, so that a void that fails does not add an account to the snapshot.
    sim.treasuryId = (await treasuryAccount(db)).id;
    sim.names.set(sim.treasuryId, 'treasury');
    for (let i = 0; i < FIRST_MARKETS; i += 1) await sim.addMarket(i);
    return sim;
  }

  private async addMarket(creator: number): Promise<void> {
    const k = this.markets.length;
    const made = await makeMarket(this.traders[creator].id, `c${(this.challenges += 1)}`);
    const [row] = await db.select().from(markets).where(eq(markets.id, made.marketId));
    const m: SimMarket = {
      id: made.marketId,
      name: `m${k}`,
      yes: made.yes,
      no: made.no,
      makerId: row.makerAccountId,
      creator,
      collateralMicro: made.collateralMicro,
    };
    this.markets.push(m);
    this.names.set(m.makerId, `maker:${m.name}`);
    this.outcomeNames.set(m.yes, `${m.name}.yes`);
    this.outcomeNames.set(m.no, `${m.name}.no`);
    this.marketNames.set(m.id, m.name);
  }

  private nameOf(id: string): string {
    return this.names.get(id) ?? `account:${id}`;
  }

  private marketAt(index: number): SimMarket {
    return this.markets[index % this.markets.length];
  }

  async snapshot(): Promise<Snap> {
    const values = new Map<string, bigint>();
    const status = new Map<string, string>();
    for (const a of await db.select({ id: accounts.id, balance: accounts.balanceMicro }).from(accounts)) {
      values.set(`bal:${this.nameOf(a.id)}`, a.balance);
    }
    for (const p of await db.select().from(positions)) {
      values.set(`pos:${this.nameOf(p.accountId)}:${this.outcomeNames.get(p.outcomeId)}`, p.sharesMicro);
    }
    for (const o of await db.select().from(outcomes)) values.set(`sh:${this.outcomeNames.get(o.id)}`, o.sharesMicro);
    for (const m of await db
      .select({ id: markets.id, status: markets.status, pot: markets.feePotMicro })
      .from(markets)) {
      status.set(this.marketNames.get(m.id) ?? m.id, m.status);
      values.set(`pot:${this.marketNames.get(m.id) ?? m.id}`, m.pot);
    }
    return { values, status };
  }

  /** Every balance and position by name, for comparing two runs. Ordered, so that two equal states print alike. */
  async finalState(): Promise<Record<string, string>> {
    const snap = await this.snapshot();
    const out: Record<string, string> = {};
    for (const key of [...snap.values.keys()].sort()) out[key] = snap.values.get(key)!.toString();
    for (const key of [...snap.status.keys()].sort()) out[`status:${key}`] = snap.status.get(key)!;
    return out;
  }

  /** What always holds, after any step. */
  async verify(): Promise<void> {
    const report = await checkMoney(db);
    expect(report.problems).toEqual([]);
    expect(report.differenceMicro).toBe(0n);
    // The two sums, read here and not by `checkMoney`: the balances, and the ledger, are what was granted.
    expect(await totalBalance()).toBe(this.granted);
    const [ledger] = await db
      .select({ total: sql<string>`coalesce(sum(${ledgerEntries.deltaMicro}), 0)` })
      .from(ledgerEntries);
    expect(BigInt(ledger.total)).toBe(this.granted);
    // Nobody but the treasury owes anything.
    const snap = await this.snapshot();
    // Every market has the maker and the creator's share the settings gave it when it opened, whatever they say now.
    for (const row of await db.select().from(markets)) {
      expect(row.maker, 'a market keeps the maker it opened with').toBe(this.config.maker ?? 'lmsr');
      expect(row.creatorFeeShareBps, 'a market keeps the share it opened with').toBe(this.config.shareBps);
    }
    // Nobody holds a YES and a NO of one market together (#218): the pair was redeemed by the order that made it.
    for (const m of this.markets) {
      for (let i = 0; i < this.traders.length; i += 1) {
        const yes = snap.values.get(`pos:t${i}:${m.name}.yes`) ?? 0n;
        const no = snap.values.get(`pos:t${i}:${m.name}.no`) ?? 0n;
        expect(minOf(yes, no), `t${i} holds a pair in ${m.name}`).toBe(0n);
      }
    }
    for (const [key, value] of snap.values) {
      if (key.startsWith('bal:') && key !== 'bal:treasury') expect(value, key).toBeGreaterThanOrEqual(0n);
      if (key.startsWith('pos:') || key.startsWith('sh:') || key.startsWith('pot:')) {
        expect(value, key).toBeGreaterThanOrEqual(0n);
      }
      // Fees sit in the maker's account: a pot is never more than what the maker holds, and nothing outlives its market.
      if (key.startsWith('pot:')) {
        const name = key.slice('pot:'.length);
        expect(value, key).toBeLessThanOrEqual(snap.values.get(`bal:maker:${name}`)!);
        if (snap.status.get(name) !== 'open') expect(value, key).toBe(0n);
      }
    }
  }

  /** Runs the whole sequence. With `check`, every step is checked against its model, and the state after it. */
  async run(ops: Op[], check = true): Promise<void> {
    if (check) await this.verify();
    for (const op of ops) {
      this.log.push(await this.step(op, check));
      if (check) await this.verify();
    }
  }

  private async step(op: Op, check: boolean): Promise<string> {
    switch (op.kind) {
      case 'buy':
      case 'sell':
      case 'close':
        return this.stepTrade(op, check);
      case 'resolve':
        return this.stepResolve(op, check);
      case 'void':
        return this.stepVoid(op, check);
      case 'transfer':
        return this.stepTransfer(op, check);
      case 'ban':
      case 'unban':
        return this.stepBan(op, check);
      case 'open':
        return this.stepOpen(op, check);
    }
  }

  /** Runs `action`; if it throws a platform error, that error's code. Anything else is a failure of the test. */
  private async attempt<T>(
    action: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; code: string; error: Error }> {
    try {
      return { ok: true, value: await action() };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && /^[a-z_]+$/.test(code)) return { ok: false, code, error: error as Error };
      throw error;
    }
  }

  /** The most shares of `side` in `m` that `balance` pays for, with the fee, by asking the engine's quote. */
  private async affordable(accountId: string, m: SimMarket, side: Side, balance: bigint): Promise<bigint> {
    let lo = 0n;
    let hi = 5_000n * 1_000_000n;
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n;
      // A maker that has nothing more to sell that far (the book ends at 99%)
      // refuses, which is "more than it pays for".
      const priced = await quote(m.id, side === 'yes' ? m.yes : m.no, mid, db, accountId).catch((error: unknown) => {
        if ((error as { code?: unknown }).code === 'invalid_size') return null;
        throw error;
      });
      if (priced && priced.costMicro + priced.feeMicro <= balance) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  private async stepTrade(op: Extract<Op, { kind: 'buy' | 'sell' | 'close' }>, check: boolean): Promise<string> {
    const before = await this.snapshot();
    let i: number;
    let m: SimMarket;
    let side: Side;
    /** The position the size of a sell or a close is a share of. */
    let pickedKey: string | null = null;
    if (op.kind === 'buy') {
      i = op.who % this.traders.length;
      m = this.marketAt(op.market);
      side = op.side;
    } else {
      // A sell is of something held, when anything is: that is where the sells that go through are. A close buys the
      // other side of it.
      const held = [...before.values]
        .filter(([key, value]) => key.startsWith('pos:') && value > 0n)
        .map(([key]) => key);
      held.sort();
      const [, holder, outcome] = (held.length > 0 ? held[op.pick % held.length] : 'pos:t0:m0.yes').split(':');
      i = Number(holder.slice(1));
      m = this.markets.find((x) => outcome.startsWith(`${x.name}.`))!;
      const picked: Side = outcome.endsWith('.yes') ? 'yes' : 'no';
      pickedKey = `pos:t${i}:${m.name}.${picked}`;
      side = op.kind === 'sell' ? picked : otherSide(picked);
    }
    const trader = this.traders[i];
    const posKey = (s: Side) => `pos:t${i}:${m.name}.${s}`;
    const held = before.values.get(posKey(side)) ?? 0n;
    const heldOther = before.values.get(posKey(otherSide(side))) ?? 0n;
    const shares =
      op.kind === 'buy'
        ? op.shares === 'afford'
          ? await this.affordable(trader.id, m, side, before.values.get(`bal:t${i}`)!)
          : BigInt(op.shares)
        : op.kind === 'sell'
          ? -max1(held, op.percent)
          : max1(before.values.get(pickedKey!) ?? 0n, op.percent);
    // The model of a redeem (issue #218), written here and not read from the engine: after the order the account's
    // pairs, at 1 each, if it can be filled at all.
    const pairs = held + shares < 0n ? 0n : minOf(held + shares, heldOther);
    const result = await this.attempt(() =>
      trade(trader.id, m.id, side === 'yes' ? m.yes : m.no, shares, MAX, null, db),
    );
    const label = `${op.kind} t${i} ${m.name} ${side} ${shares}`;
    const after = await this.snapshot();
    if (!result.ok) {
      if (check) {
        // A refusal changes nothing, and for the reasons its model gives.
        expect(changes(before, after), label).toEqual({});
        if (before.status.get(m.name) !== 'open') expect(result.code, label).toBe('market_not_open');
        else if (this.banned.has(i)) expect(result.code, label).toBe('account_banned');
        else expect(['invalid_size', 'insufficient_balance', 'insufficient_shares'], label).toContain(result.code);
        if (result.code === 'insufficient_shares') expect(held + shares, label).toBeLessThan(0n);
        if (result.code === 'insufficient_balance') {
          // What the pairs it would close pay counts towards the cost, which includes the fee.
          const details = (result.error as { details?: { costMicro?: string } }).details;
          expect(BigInt(details?.costMicro ?? '0'), label).toBeGreaterThan(before.values.get(`bal:t${i}`)! + pairs);
        }
      }
      return `${label} -> ${result.code}`;
    }
    const fill = result.value;
    if (check) {
      expect(before.status.get(m.name), label).toBe('open');
      expect(this.banned.has(i), label).toBe(false);
      // No naked short: a sell is of what is held.
      expect(held + shares, label).toBeGreaterThanOrEqual(0n);
      expect(fill.costMicro === 0n, label).toBe(false);
      // The fee: on the cash of the trade, up from a buy's cost and out of a sell's proceeds, never more than the cash,
      // and nothing on the pairs a redeem closes (which are paid at 1, apart from the cost).
      const fee = modelFee(shares, fill.costMicro, this.config.feeBps);
      expect(fill.feeMicro, label).toBe(fee);
      expect(fee >= 0n && fee <= abs(fill.costMicro), label).toBe(true);
      if (this.config.feeBps === 0) expect(fee, label).toBe(0n);
      // The trade moves its cost and fee, whole, between the trader and the maker, and the shares to the trader. The
      // fee joins the market's pot. The pairs it leaves the account holding are redeemed: the maker pays 1 for each,
      // and both outcomes lose it in the account's positions and in the market's shares.
      const expected: Changes = {};
      add(expected, `bal:t${i}`, -fill.costMicro - fee + pairs);
      add(expected, `bal:maker:${m.name}`, fill.costMicro + fee - pairs);
      add(expected, `pot:${m.name}`, fee);
      add(expected, posKey(side), shares - pairs);
      add(expected, `sh:${m.name}.${side}`, shares - pairs);
      add(expected, posKey(otherSide(side)), -pairs);
      add(expected, `sh:${m.name}.${otherSide(side)}`, -pairs);
      expect(changes(before, after), label).toEqual(expected);
      expect(fill.balanceAfterMicro, label).toBe(after.values.get(`bal:t${i}`));
      // What the order record and the fill say agree.
      const [record] = await db.select().from(orders).where(eq(orders.id, fill.orderId));
      expect(record.feeMicro, label).toBe(fee);
      expect(fill.positionAfterMicro, label).toBe(after.values.get(posKey(side)) ?? 0n);
      expect(fill.redeemedPairsMicro, label).toBe(pairs);
      expect(fill.redeemPayoutMicro, label).toBe(pairs);
      // Nobody is left holding a pair, but one that held it before this rule.
      expect(minOf(after.values.get(posKey('yes')) ?? 0n, after.values.get(posKey('no')) ?? 0n), label).toBe(0n);
      // A buy is paid and a sell pays, and the price moves with the trade (and not with the redeem).
      expect(fill.costMicro > 0n, label).toBe(shares > 0n);
      expect(fill.priceAfter > fill.priceBefore, label).toBe(shares > 0n);
    }
    if (pairs > 0n) this.redeemed.set(`${m.name}|t${i}`, (this.redeemed.get(`${m.name}|t${i}`) ?? 0n) + pairs);
    return `${label} -> ${fill.costMicro}${pairs > 0n ? ` redeemed ${pairs}` : ''}`;
  }

  private async stepResolve(op: Extract<Op, { kind: 'resolve' }>, check: boolean): Promise<string> {
    const m = this.marketAt(op.market);
    const before = await this.snapshot();
    const resolved = await resolve(m.id, op.verdict, null, db);
    const after = await this.snapshot();
    const label = `resolve ${m.name} ${op.verdict}`;
    if (check) {
      const open = before.status.get(m.name) === 'open';
      expect(resolved, label).toBe(open);
      const expected: Changes = {};
      if (open) {
        // Each winning share pays 1; the maker pays it and sends what is left to the market's creator; every position is cleared.
        // What is left is its balance less the fee pot: the creator gets it, and out of the pot what repays its loss (up
        // to the collateral) and its share of the rest, the treasury the rest of the pot.
        const makerBefore = before.values.get(`bal:maker:${m.name}`)!;
        const pot = before.values.get(`pot:${m.name}`) ?? 0n;
        let paid = 0n;
        for (const [key, shares] of before.values) {
          if (!key.startsWith('pos:') || !key.includes(`:${m.name}.`)) continue;
          add(expected, key, -shares);
          if (key.endsWith(`.${op.verdict}`)) {
            add(expected, `bal:${key.split(':')[1]}`, shares);
            paid += shares;
          }
        }
        add(expected, `bal:maker:${m.name}`, -makerBefore);
        const remainder = makerBefore - pot - paid;
        const loss = max0(m.collateralMicro - remainder);
        const used = pot < loss ? pot : loss;
        const share = ((pot - used) * BigInt(this.config.shareBps)) / 10_000n;
        add(expected, `bal:t${m.creator}`, remainder + used + share);
        add(expected, 'bal:treasury', pot - used - share);
        add(expected, `pot:${m.name}`, -pot);
        expect(remainder, label).toBeGreaterThanOrEqual(0n);
        expect(after.status.get(m.name), label).toBe('resolved');
      }
      expect(changes(before, after), label).toEqual(expected);
    }
    return `${label} -> ${resolved}`;
  }

  private async stepVoid(op: Extract<Op, { kind: 'void' }>, check: boolean): Promise<string> {
    const m = this.marketAt(op.market);
    const before = await this.snapshot();
    const maxShortfall = op.accept ? MAX : 0n;
    const label = `void ${m.name} ${op.accept ? 'accepting a shortfall' : ''}`.trim();

    // What a void moves: every account gets back its net stake, the creator's with the collateral; one that took out
    // more than it put in pays back as far as it holds; the treasury pays what is missing.
    const stakes = new Map<string, bigint>();
    // What each paid in fees comes back with its cost: no fee survives a void.
    for (const o of await db.select().from(orders).where(eq(orders.marketId, m.id))) {
      const name = this.nameOf(o.accountId);
      const fee = modelFee(o.sharesMicro, o.costMicro, this.config.feeBps);
      stakes.set(name, (stakes.get(name) ?? 0n) + o.costMicro + fee);
    }
    // What its redeems paid it is already out of the pool and in its balance: not paid back again (#218).
    for (const [key, pairs] of this.redeemed) {
      const [market, name] = key.split('|');
      if (market === m.name) stakes.set(name, (stakes.get(name) ?? 0n) - pairs);
    }
    stakes.set(`t${m.creator}`, (stakes.get(`t${m.creator}`) ?? 0n) + m.collateralMicro);
    const expected: Changes = {};
    let paidOut = 0n;
    let collected = 0n;
    for (const [name, stake] of stakes) {
      if (stake > 0n) {
        paidOut += stake;
        add(expected, `bal:${name}`, stake);
      } else if (stake < 0n) {
        const held = before.values.get(`bal:${name}`)!;
        const took = held < -stake ? max0(held) : -stake;
        collected += took;
        add(expected, `bal:${name}`, -took);
      }
    }
    const makerBefore = before.values.get(`bal:maker:${m.name}`)!;
    const shortfall = max0(paidOut - makerBefore - collected);
    add(expected, `bal:maker:${m.name}`, collected + shortfall - paidOut);
    add(expected, 'bal:treasury', -shortfall);
    for (const [key, shares] of before.values) {
      if (key.startsWith('pos:') && key.includes(`:${m.name}.`)) add(expected, key, -shares);
    }
    add(expected, `pot:${m.name}`, -(before.values.get(`pot:${m.name}`) ?? 0n));

    const open = before.status.get(m.name) === 'open';
    const result = await this.attempt(() => voidIt(m.id, this.admins[0].id, 'a reason', db, maxShortfall));
    const after = await this.snapshot();
    if (!result.ok) {
      if (check) {
        expect(changes(before, after), label).toEqual({});
        if (!open) expect(['market_already_resolved', 'market_not_open'], label).toContain(result.code);
        else {
          expect(result.code, label).toBe('void_shortfall');
          expect(shortfall > maxShortfall, label).toBe(true);
        }
      }
      return `${label} -> ${result.code}`;
    }
    if (check) {
      expect(open, label).toBe(true);
      expect(shortfall <= maxShortfall, label).toBe(true);
      expect(changes(before, after), label).toEqual(expected);
      expect(after.status.get(m.name), label).toBe('voided');
      // The maker pays out exactly what it holds: nothing is left in it, and nothing was short.
      expect(after.values.get(`bal:maker:${m.name}`), label).toBe(0n);
    }
    return `${label} -> ${shortfall}`;
  }

  private async stepTransfer(op: Extract<Op, { kind: 'transfer' }>, check: boolean): Promise<string> {
    const from = op.from % this.traders.length;
    const to = op.to % this.traders.length;
    const amount = BigInt(op.amount);
    const before = await this.snapshot();
    const label = `transfer t${from} t${to} ${amount}`;
    // Only what an account earned beyond its grants, and at most 100 in a day, may be sent.
    const earned = max0(before.values.get(`bal:t${from}`)! - this.grants[from]);
    const room = max0(TRANSFER_DAILY_MAX_MICRO - this.sent[from]);
    const sendable = earned < room ? earned : room;
    const allowed = from !== to && !this.banned.has(from) && amount >= TRANSFER_MIN_MICRO && amount <= sendable;
    const result = await this.attempt(() =>
      sendTransfer({ fromAccountId: this.traders[from].id, to: `t${to}`, amountMicro: amount }, db),
    );
    const after = await this.snapshot();
    if (check) {
      expect(result.ok, label).toBe(allowed);
      expect(changes(before, after), label).toEqual(
        allowed ? { [`bal:t${from}`]: -amount, [`bal:t${to}`]: amount } : {},
      );
    }
    if (!result.ok) return `${label} -> ${result.code}`;
    this.sent[from] += amount;
    return `${label} -> sent`;
  }

  private async stepBan(op: Extract<Op, { kind: 'ban' | 'unban' }>, check: boolean): Promise<string> {
    const i = op.who % this.traders.length;
    const before = await this.snapshot();
    if (op.kind === 'ban') {
      await banAccount({ handle: `t${i}`, reason: 'a reason', by: this.admins[0] }, db);
      this.banned.add(i);
    } else {
      await liftBan({ handle: `t${i}`, by: this.admins[0] }, db);
      this.banned.delete(i);
    }
    // A ban stops what the account does; its money and its positions stay as they are.
    if (check) expect(changes(before, await this.snapshot()), `${op.kind} t${i}`).toEqual({});
    return `${op.kind} t${i}`;
  }

  private async stepOpen(op: Extract<Op, { kind: 'open' }>, check: boolean): Promise<string> {
    const i = op.who % this.traders.length;
    const before = await this.snapshot();
    const label = `open by t${i} as m${this.markets.length}`;
    const least = marketCollateralMicro();
    const balance = before.values.get(`bal:t${i}`)!;
    const result = await this.attempt(() => this.addMarket(i));
    if (!result.ok) {
      if (check) {
        expect(this.markets.length, label).toBe(Number(before.status.size));
        expect(result.code, label).toBe(this.banned.has(i) ? 'account_banned' : 'insufficient_balance');
        // Poor, not banned: the collateral is the least, plus at most a micro-unit of rounding.
        if (!this.banned.has(i)) expect(balance < least + 1n, label).toBe(true);
      }
      return `${label} -> ${result.code}`;
    }
    const m = this.markets[this.markets.length - 1];
    if (check) {
      expect(this.banned.has(i), label).toBe(false);
      expect(balance >= least, label).toBe(true);
      const after = await this.snapshot();
      // The creator pays the collateral into the new maker, and the market has no shares.
      expect(changes(before, after), label).toEqual({
        [`bal:t${i}`]: -m.collateralMicro,
        [`bal:maker:${m.name}`]: m.collateralMicro,
      });
    }
    return `${label} -> ${m.collateralMicro}`;
  }
}

const minOf = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const abs = (x: bigint): bigint => (x < 0n ? -x : x);

/**
 * The fee of a trade by the rule in `MONEY.md`, written again here: the basis points of the smaller of what the cash
 * of the trade is and what it falls short of paying (a micro-share pays one micro-unit), rounded up, and never more
 * than the cash.
 */
function modelFee(shares: bigint, cost: bigint, bps: number): bigint {
  const cash = abs(cost);
  const room = abs(shares) - cash;
  const base = cash < room ? cash : room;
  if (bps === 0 || base <= 0n) return 0n;
  const fee = (BigInt(bps) * base + 9_999n) / 10_000n;
  return fee < cash ? fee : cash;
}
const otherSide = (s: Side): Side => (s === 'yes' ? 'no' : 'yes');

/** A sell of `percent` of `held`, in micro-shares, and at least one. */
function max1(held: bigint, percent: number): bigint {
  const part = (held * BigInt(percent)) / 100n;
  return part > 0n ? part : 1n;
}
