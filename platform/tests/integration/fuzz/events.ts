import { banAccount, liftBan } from '@/server/bans';
import { pauseMarket, resolve, resumeMarket, trade, type Fill } from '@/server/engine';
import { voidIt } from '@/server/market-admin';
import { CREATOR_FEE_SHARE_BPS_KEY, TRADE_FEE_BPS_KEY } from '@/server/settings';
import { settings } from '@/db/schema';
import { prices as lmsrPrices } from '@/lib/lmsr';
import { db } from '../helpers';
import {
  decideTrade,
  indexOf,
  max0,
  MICRO,
  NO_LIMIT,
  otherSide,
  potSplit,
  type MMarket,
  type Model,
  type Side,
} from './model';
import type { World } from './world';

/**
 * One operation, run on the real database and then held against the model. `run` does the call and keeps what came back
 * (a fill, a refusal); `apply` checks that result against what the model says should have happened at this point of
 * the sequence and moves the model on. `apply` works on a copy of the model and returns what is wrong, so that two
 * operations run together can be tried in either order (`run.ts`, `serialise`): the pair is right when it equals one
 * of the two serial runs, which is what the market's lock is for.
 */
export abstract class Ev {
  abstract describe(): string;
  abstract run(w: World): Promise<void>;
  abstract apply(model: Model): string[];
  /** Whether the operation changed anything: when none of a step's did, the tables must be as they were. */
  abstract changed(): boolean;
  /** What this result shows the run has covered, to count: "trade filled", "trade refused: insufficient_balance". */
  tags(): string[] {
    return [this.constructor.name.replace(/Ev$/, '').toLowerCase()];
  }
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; code: string; error: Error };

/** Runs `action`; a platform refusal (an error with a code) is a result, anything else (a deadlock, a bug) is thrown. */
export async function attempt<T>(action: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await action() };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[a-z_]+$/.test(code)) return { ok: false, code, error: error as Error };
    throw error;
  }
}

const show = <T>(r: Outcome<T> | undefined, ok: (v: T) => string): string =>
  r === undefined ? 'not run' : r.ok ? ok(r.value) : `refused ${r.code}`;

// ---------------------------------------------------------------------------
// an order
// ---------------------------------------------------------------------------

export interface TradePlan {
  trader: string;
  market: number;
  side: Side;
  /** Signed: a sell is negative. */
  shares: bigint;
  maxCost: bigint;
  key: string | null;
}

export class TradeEv extends Ev {
  result?: Outcome<Fill>;

  constructor(
    readonly plan: TradePlan,
    readonly name: string,
  ) {
    super();
  }

  describe(): string {
    const p = this.plan;
    const limit = p.maxCost === NO_LIMIT ? '' : ` max ${p.maxCost}`;
    return `${this.name} ${p.trader} m${p.market} ${p.side} ${p.shares}${limit}${p.key ? ` key ${p.key}` : ''} -> ${show(this.result, (f) => `${f.replayed ? 'replayed ' : ''}cost ${f.costMicro} fee ${f.feeMicro}${f.redeemedPairsMicro > 0n ? ` redeemed ${f.redeemedPairsMicro}` : ''}`)}`;
  }

  async run(w: World): Promise<void> {
    const p = this.plan;
    const m = w.model.markets[p.market];
    this.result = await attempt(() =>
      trade(w.id(p.trader), m.id, p.side === 'yes' ? m.yesId : m.noId, p.shares, p.maxCost, p.key, db),
    );
  }

  changed(): boolean {
    return this.result?.ok === true && !this.result.value.replayed;
  }

  /**
   * An order on a market with resting orders crosses a book the model does not keep: what is known (the market's state,
   * a ban, which refusals are possible) is held, the rest is read back from the database after it (`stale`).
   */
  private applyOpaque(model: Model, m: MMarket): string[] {
    const r = this.result!;
    const p = this.plan;
    const refusal =
      m.status !== 'open'
        ? 'market_not_open'
        : m.paused
          ? 'market_paused'
          : model.banned.has(p.trader)
            ? 'account_banned'
            : null;
    if (refusal) return !r.ok && r.code === refusal ? [] : [`expected ${refusal}, got ${show(r, () => 'a fill')}`];
    if (!r.ok) return BOOK_REFUSALS.has(r.code) ? [] : [`refused with ${r.code}, which a book market does not give`];
    model.stale = true;
    if (p.key)
      model.keys.set(`${p.trader}|${p.key}`, {
        market: p.market,
        side: p.side,
        shares: p.shares,
        orderId: r.value.orderId,
      });
    return [];
  }

  override tags(): string[] {
    const r = this.result;
    if (!r) return [];
    if (!r.ok) return [`trade refused: ${r.code}`];
    return [
      r.value.replayed ? 'trade replayed' : 'trade filled',
      ...(r.value.redeemedPairsMicro > 0n ? ['trade redeemed a pair'] : []),
    ];
  }

  apply(model: Model): string[] {
    const p = this.plan;
    const r = this.result!;
    const m = model.markets[p.market];
    const out: string[] = [];
    const keyId = p.key ? `${p.trader}|${p.key}` : null;
    const known = keyId ? model.keys.get(keyId) : undefined;

    if (known) {
      // A retry (#48, `findFillByIdempotencyKey`): the same key and the same order returns the first fill and changes
      // nothing; the same key for another order is a mistake and is refused.
      const same = known.market === p.market && known.side === p.side && known.shares === p.shares;
      if (!same) {
        if (r.ok || r.code !== 'idempotency_conflict') {
          out.push(
            `a key used for another order must be refused with idempotency_conflict, got ${show(r, () => 'a fill')}`,
          );
        }
      } else if (!r.ok) out.push(`a retry must return the first fill, got a refusal ${r.code}`);
      else {
        if (!r.value.replayed) out.push('a retry must be marked replayed');
        if (r.value.orderId !== known.orderId) out.push('a retry must return the first order, not make another');
      }
      return out;
    }

    if (m.opaque) return this.applyOpaque(model, m);
    const verdict = decideTrade(model, p);
    if (!r.ok) {
      if (!('refused' in verdict)) {
        out.push(`refused with ${r.code}, but the model says it fills at cost ${verdict.cost} and fee ${verdict.fee}`);
      } else if (verdict.refused !== r.code) {
        out.push(`refused with ${r.code}, the model expects ${verdict.refused}`);
      }
      return out;
    }
    const fill = r.value;
    if ('refused' in verdict) {
      out.push(`filled (cost ${fill.costMicro}), but the model expects ${verdict.refused}`);
      return out;
    }
    if (fill.replayed) out.push('a fresh order came back as a replay');
    if (fill.costMicro !== verdict.cost)
      out.push(`cost ${fill.costMicro}, the maker prices ${verdict.cost} for the state the model has`);
    if (fill.feeMicro !== verdict.fee)
      out.push(`fee ${fill.feeMicro}, MONEY.md's rule gives ${verdict.fee} at ${model.feeBps} bps`);
    if (fill.redeemedPairsMicro !== verdict.pairs)
      out.push(`redeemed ${fill.redeemedPairsMicro} pairs, the model expects ${verdict.pairs} (MONEY rule 8)`);
    if (fill.redeemPayoutMicro !== verdict.pairs)
      out.push(`the redeem paid ${fill.redeemPayoutMicro}, 1 for each of ${verdict.pairs} pairs (MONEY rule 8)`);
    if (fill.sharesMicro !== p.shares) out.push(`the fill is for ${fill.sharesMicro} shares, not ${p.shares}`);
    if (Math.abs(fill.priceBefore - verdict.before) > 1e-12 || Math.abs(fill.priceAfter - verdict.after) > 1e-12) {
      out.push(
        `prices ${fill.priceBefore} to ${fill.priceAfter}, the maker says ${verdict.before} to ${verdict.after}`,
      );
    }
    // MONEY rule 6, with no help from the maker: the LMSR's cost, computed another way, is what the trader pays rounded
    // up. (The book's cost depends on the path through a level, `specs/market-maker.md` 3.3: it is held to the pool's
    // lower bound in `world.ts`, which is the lemma.)
    if (m.maker === 'lmsr') {
      const [yes, no] = [Number(m.yes), Number(m.no)];
      const p0 = lmsrPrices([yes, no], m.b)[indexOf(p.side)];
      const exact = m.b * Math.log(1 - p0 + p0 * Math.exp(Number(p.shares) / m.b));
      const over = Number(fill.costMicro) - exact;
      if (over < -0.01 || over > 1.01)
        out.push(`MONEY rule 6: the LMSR trade is worth ${exact} and was charged ${fill.costMicro}`);
    }

    // The model moves: the trader pays the cost and the fee and is paid the pairs, the maker holds them, the fee is in the pot.
    const { pairs } = verdict;
    model.add(p.trader, -fill.costMicro - fill.feeMicro + pairs);
    model.add(`maker:${m.name}`, fill.costMicro + fill.feeMicro - pairs);
    m.pot += fill.feeMicro;
    const held = { ...model.heldBy(m, p.trader) };
    held[p.side] += p.shares - pairs;
    held[otherSide(p.side)] -= pairs;
    m.held.set(p.trader, held);
    m[p.side] += p.shares - pairs;
    m[otherSide(p.side)] -= pairs;
    m.orders.push({
      id: fill.orderId,
      trader: p.trader,
      side: p.side,
      shares: p.shares,
      cost: fill.costMicro,
      fee: fill.feeMicro,
      redeemed: pairs,
    });
    if (keyId) model.keys.set(keyId, { market: p.market, side: p.side, shares: p.shares, orderId: fill.orderId });
    if (fill.balanceAfterMicro !== model.bal(p.trader)) {
      out.push(`the fill says the balance after is ${fill.balanceAfterMicro}, the model has ${model.bal(p.trader)}`);
    }
    if (fill.positionAfterMicro !== held[p.side])
      out.push(`the fill says the position after is ${fill.positionAfterMicro}, the model has ${held[p.side]}`);
    if (m.maker === 'book') {
      // The book is cut at 99% and 1% (`specs/market-maker.md` 3): a market never leaves it, whatever an order asks for.
      const yes = lmsrPrices([Number(m.yes), Number(m.no)], m.b)[0];
      if (yes > 0.99 + 1e-6 || yes < 0.01 - 1e-6)
        out.push(`the book is at ${yes} after the order, past its last level (99% and 1%)`);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// the end of a market
// ---------------------------------------------------------------------------

/** What an order may be refused for on a market with resting orders: the book decides which, the model does not. */
export const BOOK_REFUSALS = new Set([
  'invalid_size',
  'slippage_exceeded',
  'insufficient_shares',
  'insufficient_balance',
  'self_cross',
  'too_many_fills',
  'would_cross',
  'fok_unfilled',
  'too_many_orders',
  'limit_orders_unsupported',
]);

export class ResolveEv extends Ev {
  result?: Outcome<boolean>;

  constructor(
    readonly market: number,
    readonly verdict: Side,
  ) {
    super();
  }

  describe(): string {
    return `resolve m${this.market} ${this.verdict} -> ${show(this.result, (v) => String(v))}`;
  }

  async run(w: World): Promise<void> {
    this.result = await attempt(() => resolve(w.model.markets[this.market].id, this.verdict, null, db));
  }

  changed(): boolean {
    return this.result?.ok === true && this.result.value;
  }

  override tags(): string[] {
    return [this.changed() ? `resolve ${this.verdict}` : 'resolve with nothing to do'];
  }

  apply(model: Model): string[] {
    const m = model.markets[this.market];
    const r = this.result!;
    const out: string[] = [];
    // A resolution is idempotent: on a market that has ended, or one that is paused, it changes nothing and says false.
    const expected = m.status === 'open' && !m.paused;
    if (!r.ok) return [`resolve was refused with ${r.code}`];
    if (r.value !== expected)
      out.push(`resolve answered ${r.value}, the market is ${m.status}${m.paused ? ' and paused' : ''}`);
    if (!expected) return out;
    if (m.opaque) {
      // Resting orders are cancelled and their escrow given back as it ends: the database says who got what.
      m.status = 'resolved';
      model.stale = true;
      return out;
    }

    // Each winning share pays 1 from the maker; the rest goes back to the funder, and out of the pot what repays its loss
    // and its share (MONEY.md, "The fee"), the treasury the rest.
    let paid = 0n;
    for (const [trader, held] of m.held) {
      if (held[this.verdict] > 0n) {
        model.add(trader, held[this.verdict]);
        paid += held[this.verdict];
      }
    }
    const makerName = `maker:${m.name}`;
    const remainder = model.bal(makerName) - m.pot - paid;
    if (remainder < 0n)
      out.push(
        `invariant 11: ${m.name}'s maker holds ${model.bal(makerName)}, less than the pot ${m.pot} and the payout ${paid}`,
      );
    const split = potSplit(m.collateral, remainder, m.pot, m.shareBps);
    model.add(m.creator, split.creator);
    model.add('treasury', split.treasury);
    model.balance.set(makerName, 0n);
    m.pot = 0n;
    m.held = new Map();
    m.status = 'resolved';
    return out;
  }
}

export class VoidEv extends Ev {
  result?: Outcome<{ shortfall: bigint }>;

  constructor(
    readonly market: number,
    readonly accept: boolean,
  ) {
    super();
  }

  describe(): string {
    return `void m${this.market}${this.accept ? ' accepting a shortfall' : ''} -> ${show(this.result, (v) => `shortfall ${v.shortfall}`)}`;
  }

  async run(w: World): Promise<void> {
    const max = this.accept ? NO_LIMIT : 0n;
    this.result = await attempt(async () => ({
      shortfall: (await voidIt(w.model.markets[this.market].id, w.admins[0].id, 'fuzz', db, max)).shortfallMicro,
    }));
  }

  changed(): boolean {
    return this.result?.ok === true;
  }

  override tags(): string[] {
    const r = this.result;
    return [!r ? 'void' : r.ok ? 'void done' : `void refused: ${r.code}`];
  }

  apply(model: Model): string[] {
    const m = model.markets[this.market];
    const r = this.result!;
    if (m.status !== 'open') {
      const code = m.status === 'resolved' ? 'market_already_resolved' : 'market_not_open';
      return r.ok || r.code !== code
        ? [`void of a ${m.status} market must be refused with ${code}, got ${show(r, () => 'ok')}`]
        : [];
    }
    if (m.opaque) {
      if (r.ok) {
        m.status = 'voided';
        model.stale = true;
      } else if (r.code !== 'void_shortfall') return [`void was refused with ${r.code}`];
      return [];
    }
    // What a void gives back (MONEY.md, "How each operation moves money"): each account its cost and fees less its
    // redeems, the funder also its collateral; an account that gained pays back as far as it holds, the treasury the rest.
    const stakes = new Map<string, bigint>();
    for (const o of m.orders) stakes.set(o.trader, (stakes.get(o.trader) ?? 0n) + o.cost + o.fee - o.redeemed);
    stakes.set(m.creator, (stakes.get(m.creator) ?? 0n) + m.collateral);
    let paidOut = 0n;
    let collected = 0n;
    const moves: [string, bigint][] = [];
    for (const [name, stake] of stakes) {
      if (stake > 0n) {
        paidOut += stake;
        moves.push([name, stake]);
      } else if (stake < 0n) {
        const held = model.bal(name);
        const took = held < -stake ? max0(held) : -stake;
        collected += took;
        moves.push([name, -took]);
      }
    }
    const makerName = `maker:${m.name}`;
    const shortfall = max0(paidOut - model.bal(makerName) - collected);
    const accepted = this.accept ? NO_LIMIT : 0n;
    if (shortfall > accepted) {
      return !r.ok && r.code === 'void_shortfall'
        ? []
        : [
            `a void that needs ${shortfall} from the treasury must be refused with void_shortfall, got ${show(r, () => 'ok')}`,
          ];
    }
    if (!r.ok) return [`void was refused with ${r.code}, the model says it goes through`];
    const out: string[] = [];
    if (r.value.shortfall !== shortfall)
      out.push(`the void needed ${r.value.shortfall} from the treasury, the model says ${shortfall}`);
    for (const [name, delta] of moves) model.add(name, delta);
    model.add(makerName, collected + shortfall - paidOut);
    model.add('treasury', -shortfall);
    m.pot = 0n;
    m.held = new Map();
    m.paused = false;
    m.status = 'voided';
    if (model.bal(makerName) !== 0n)
      out.push(`MONEY rule 5: a void must empty the maker of ${m.name}, ${model.bal(makerName)} is left`);
    return out;
  }
}

// ---------------------------------------------------------------------------
// admin operations
// ---------------------------------------------------------------------------

export class PauseEv extends Ev {
  result?: Outcome<unknown>;

  constructor(
    readonly market: number,
    readonly pause: boolean,
  ) {
    super();
  }

  describe(): string {
    return `${this.pause ? 'pause' : 'resume'} m${this.market} -> ${show(this.result, () => 'ok')}`;
  }

  async run(w: World): Promise<void> {
    const id = w.model.markets[this.market].id;
    this.result = await attempt(() =>
      this.pause ? pauseMarket(id, w.admins[1].id, 'fuzz', db) : resumeMarket(id, w.admins[1].id, 'fuzz', db),
    );
  }

  changed(): boolean {
    return this.result?.ok === true;
  }

  apply(model: Model): string[] {
    const m = model.markets[this.market];
    const r = this.result!;
    const refusal =
      m.status === 'resolved'
        ? 'market_already_resolved'
        : m.status !== 'open'
          ? 'market_not_open'
          : this.pause && m.paused
            ? 'market_paused'
            : !this.pause && !m.paused
              ? 'market_not_paused'
              : null;
    if (refusal) return r.ok || r.code !== refusal ? [`${this.describe()}: expected ${refusal}`] : [];
    if (!r.ok) return [`refused with ${r.code}, the market is ${m.paused ? '' : 'not '}paused`];
    m.paused = this.pause;
    return [];
  }
}

/** An admin changes the trade fee: it applies from the next order (`getTradeFeeBps` reads it under the market's lock). */
export class FeeEv extends Ev {
  constructor(readonly bps: number) {
    super();
  }

  describe(): string {
    return `set the fee to ${this.bps} bps`;
  }

  async run(): Promise<void> {
    await db
      .insert(settings)
      .values({ key: TRADE_FEE_BPS_KEY, value: this.bps })
      .onConflictDoUpdate({ target: settings.key, set: { value: this.bps } });
  }

  changed(): boolean {
    return true;
  }

  apply(model: Model): string[] {
    model.feeBps = this.bps;
    return [];
  }
}

/** An admin changes the creator's share: it touches only the markets opened after it (a market keeps its own). */
export class ShareEv extends Ev {
  constructor(readonly bps: number) {
    super();
  }

  describe(): string {
    return `set the creator's share to ${this.bps} bps`;
  }

  async run(): Promise<void> {
    await db
      .insert(settings)
      .values({ key: CREATOR_FEE_SHARE_BPS_KEY, value: this.bps })
      .onConflictDoUpdate({ target: settings.key, set: { value: this.bps } });
  }

  changed(): boolean {
    return true;
  }

  apply(model: Model): string[] {
    model.nextShareBps = this.bps;
    return [];
  }
}

export class BanEv extends Ev {
  done = false;

  constructor(
    readonly trader: string,
    readonly ban: boolean,
  ) {
    super();
  }

  describe(): string {
    return `${this.ban ? 'ban' : 'unban'} ${this.trader}`;
  }

  async run(w: World): Promise<void> {
    if (this.ban) await banAccount({ handle: this.trader, reason: 'fuzz', by: w.admins[0].account }, db);
    else await liftBan({ handle: this.trader, by: w.admins[0].account }, db);
    this.done = true;
  }

  changed(): boolean {
    return this.done;
  }

  apply(model: Model): string[] {
    if (this.ban) {
      model.banned.add(this.trader);
      // A ban cancels the account's open limit orders and gives the funds on hold back (#219): read back.
      model.stale = true;
    } else model.banned.delete(this.trader);
    return [];
  }
}

export class OpenEv extends Ev {
  result?: Outcome<MMarket>;

  constructor(
    readonly creator: number,
    readonly maker: string,
    readonly collateralUnits: number,
  ) {
    super();
  }

  describe(): string {
    return `t${this.creator} opens a ${this.maker} market with ${this.collateralUnits} -> ${show(this.result, (m) => m.name)}`;
  }

  async run(w: World): Promise<void> {
    this.result = await attempt(() => w.openMarket(this.creator, this.maker, this.collateralUnits));
  }

  changed(): boolean {
    return this.result?.ok === true;
  }

  apply(model: Model): string[] {
    const r = this.result!;
    const who = `t${this.creator}`;
    const collateral = BigInt(this.collateralUnits) * MICRO;
    const refusal = model.banned.has(who)
      ? 'account_banned'
      : model.bal(who) < collateral
        ? 'insufficient_balance'
        : null;
    if (refusal)
      return r.ok || r.code !== refusal
        ? [`opening a market must be refused with ${refusal}, got ${show(r, (m) => m.name)}`]
        : [];
    if (!r.ok) return [`opening a market was refused with ${r.code}`];
    const m = r.value;
    model.markets.push({ ...m, held: new Map(), orders: [] });
    model.balance.set(`maker:${m.name}`, collateral);
    model.add(who, -collateral);
    // A market keeps the share the setting gave when it opened (MONEY.md, "The fee").
    return m.shareBps === model.nextShareBps
      ? []
      : [`the market opened with a creator's share of ${m.shareBps} bps, the setting was ${model.nextShareBps}`];
  }
}
