import fc from 'fast-check';
import { makerTypes } from '@/server/makers';
import { BanEv, FeeEv, OpenEv, PauseEv, ResolveEv, ShareEv, TradeEv, VoidEv, type Ev, type TradePlan } from './events';
import { featureCommands } from './features';
import { NO_LIMIT, otherSide, priceOf, sharesFor, sizeText, type Model, type Side, type Size } from './model';
import { step } from './run';
import type { World } from './world';

/**
 * The random operations (`fc.commands`): fast-check draws a list of them, runs it on the world, and when something
 * breaks, shrinks the list to the shortest that still breaks. A command holds only what was drawn (which trader, how big
 * in the terms of `Size`); what it means is worked out when it runs, against the model as it is then, so that a shrunk
 * list still makes sense. Every command is one `step` (`run.ts`): any of them may be refused, and that is checked too.
 */

type Cmd = fc.AsyncCommand<Model, World>;

const side = fc.constantFrom<Side>('yes', 'no');
const delta = fc.constantFrom(-1, 0, 0, 1);

/** Sizes of a buy: dust, plain sizes, then the edges (the price a book ends at, what the whole book takes, all one can pay). */
const buySize: fc.Arbitrary<Size> = fc.oneof(
  { weight: 2, arbitrary: fc.integer({ min: 1, max: 60 }).map((n): Size => ({ k: 'micro', n })) },
  { weight: 2, arbitrary: fc.integer({ min: 1_000, max: 50_000 }).map((n): Size => ({ k: 'units', n })) },
  { weight: 4, arbitrary: fc.integer({ min: 100_000, max: 5_000_000 }).map((n): Size => ({ k: 'units', n })) },
  { weight: 3, arbitrary: fc.integer({ min: 5_000_000, max: 120_000_000 }).map((n): Size => ({ k: 'units', n })) },
  { weight: 1, arbitrary: fc.integer({ min: 100_000_000, max: 2_000_000_000 }).map((n): Size => ({ k: 'units', n })) },
  {
    weight: 2,
    arbitrary: fc
      .tuple(fc.constantFrom(1, 10, 50, 99, 100), delta)
      .map(([pct, d]): Size => ({ k: 'afford', pct, delta: d })),
  },
  {
    weight: 3,
    arbitrary: fc
      .tuple(fc.constantFrom(1, 2, 10, 25, 50, 75, 98, 99, 99.5), delta)
      .map(([target, d]): Size => ({ k: 'price', target, delta: d })),
  },
  { weight: 2, arbitrary: delta.map((d): Size => ({ k: 'limit', delta: d })) },
);

/** Sizes of a sell: a share of the position held, the whole of it and one micro-share over, or a plain size. */
const sellSize: fc.Arbitrary<Size> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc
      .tuple(fc.integer({ min: 1, max: 100 }), delta)
      .map(([pct, d]): Size => ({ k: 'held', pct, delta: d })),
  },
  { weight: 3, arbitrary: delta.map((d): Size => ({ k: 'held', pct: 100, delta: d })) },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 5_000_000 }).map((n): Size => ({ k: 'units', n })) },
);

export interface TradeSpec {
  kind: 'buy' | 'sell' | 'close';
  who: number;
  market: number;
  side: Side;
  /** Which position held a sell or a close is of. */
  pick: number;
  size: Size;
  keyed: boolean;
  /** The slippage limit: none, the quoted cost, or one micro-unit below it (`slippage_exceeded`). */
  limit: 'none' | 'exact' | 'below';
}

const limitArb = fc.constantFrom<TradeSpec['limit']>('none', 'none', 'none', 'none', 'exact', 'below');

const tradeSpec: fc.Arbitrary<TradeSpec> = fc.oneof(
  {
    weight: 10,
    arbitrary: fc.record({
      kind: fc.constant('buy' as const),
      who: fc.nat(),
      market: fc.nat(),
      side,
      pick: fc.constant(0),
      size: buySize,
      keyed: fc.boolean(),
      limit: limitArb,
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('sell' as const),
      who: fc.constant(0),
      market: fc.constant(0),
      side: fc.constant<Side>('yes'),
      pick: fc.nat(),
      size: sellSize,
      keyed: fc.boolean(),
      limit: limitArb,
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('close' as const),
      who: fc.constant(0),
      market: fc.constant(0),
      side: fc.constant<Side>('yes'),
      pick: fc.nat(),
      size: fc.tuple(fc.integer({ min: 1, max: 150 }), delta).map(([pct, d]): Size => ({ k: 'held', pct, delta: d })),
      keyed: fc.boolean(),
      limit: limitArb,
    }),
  },
);

const specText = (s: TradeSpec) =>
  s.kind === 'buy'
    ? `buy t${s.who} m${s.market} ${s.side} ${sizeText(s.size)}`
    : `${s.kind} #${s.pick} ${sizeText(s.size)}`;
const withText = (s: TradeSpec) =>
  `${specText(s)}${s.keyed ? ' keyed' : ''}${s.limit === 'none' ? '' : ` limit ${s.limit}`}`;

/** The positions an account holds, in a stable order, for a sell or a close to pick one of. */
function positionsHeld(model: Model): { trader: string; market: number; side: Side }[] {
  const out: { trader: string; market: number; side: Side }[] = [];
  model.markets.forEach((m, market) => {
    for (const [trader, held] of [...m.held].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (held.yes > 0n) out.push({ trader, market, side: 'yes' });
      if (held.no > 0n) out.push({ trader, market, side: 'no' });
    }
  });
  return out;
}

/** The order a spec stands for, against the model as it is now. */
export function planOf(w: World, spec: TradeSpec): TradePlan {
  const model = w.model;
  let trader: string;
  let market: number;
  let side: Side;
  if (spec.kind === 'buy') {
    trader = `t${spec.who % w.traders.length}`;
    market = spec.market % model.markets.length;
    side = spec.side;
  } else {
    const held = positionsHeld(model);
    // Something held, when anything is: that is where the sells and the closes that go through are. Otherwise one
    // micro-share of what is not held, which must be refused.
    const picked = held.length > 0 ? held[spec.pick % held.length] : { trader: 't0', market: 0, side: 'yes' as Side };
    trader = picked.trader;
    market = picked.market;
    side = spec.kind === 'sell' ? picked.side : otherSide(picked.side);
  }
  const m = model.markets[market];
  let shares: bigint;
  if (spec.kind === 'close') {
    // Buys the other side of the position picked, a share of its size: the pairs the order then holds are redeemed.
    const heldSide = otherSide(side);
    const size = spec.size.k === 'held' ? spec.size : { k: 'held' as const, pct: 100, delta: 0 };
    shares = -sharesFor(model, m, trader, heldSide, size);
  } else if (spec.kind === 'sell') {
    const size = spec.size;
    shares =
      size.k === 'held'
        ? sharesFor(model, m, trader, side, size)
        : size.k === 'units' || size.k === 'micro'
          ? -BigInt(size.n)
          : -1n;
  } else {
    shares = sharesFor(model, m, trader, side, spec.size);
  }
  let maxCost = NO_LIMIT;
  if (spec.limit !== 'none') {
    const priced = priceOf(m, side, shares);
    if (!('refused' in priced)) maxCost = spec.limit === 'exact' ? priced.cost : priced.cost - 1n;
  }
  return { trader, market, side, shares, maxCost, key: spec.keyed ? w.nextKey() : null };
}

abstract class StepCommand implements Cmd {
  check(_model: Readonly<Model>): boolean {
    return true;
  }
  async run(_model: Model, w: World): Promise<void> {
    await step(w, this.events(w));
  }
  abstract events(w: World): Ev[];
  abstract toString(): string;
}

class TradeCmd extends StepCommand {
  constructor(readonly spec: TradeSpec) {
    super();
  }
  events(w: World): Ev[] {
    return [new TradeEv(planOf(w, this.spec), this.spec.kind)];
  }
  toString(): string {
    return withText(this.spec);
  }
}

/** What runs beside a trade, started with it: another order on the same market, the end of the market, a pause, a fee change. */
export type Beside =
  | { t: 'order'; spec: TradeSpec }
  | { t: 'same'; spec: TradeSpec }
  | { t: 'retry' }
  | { t: 'resolve'; verdict: Side }
  | { t: 'void'; accept: boolean }
  | { t: 'pause' }
  | { t: 'fee'; bps: number };

class ConcurrentCmd extends StepCommand {
  constructor(
    readonly first: TradeSpec,
    readonly beside: Beside,
  ) {
    super();
  }
  events(w: World): Ev[] {
    const a = planOf(w, { ...this.first, keyed: this.first.keyed || this.beside.t === 'retry' });
    const first = new TradeEv(a, this.first.kind);
    const b = this.beside;
    switch (b.t) {
      case 'order':
        return [first, new TradeEv(planOf(w, b.spec), b.spec.kind)];
      case 'same': {
        // Another order on the same market (the engine's `lockMarket` must serialise them), at once.
        const spec: TradeSpec = { ...b.spec, kind: 'buy', market: a.market };
        return [first, new TradeEv(planOf(w, spec), 'buy')];
      }
      case 'retry':
        // The same order, with the same key, twice: one fill and one replay, never two orders.
        return [first, new TradeEv({ ...a }, 'retry')];
      case 'resolve':
        return [first, new ResolveEv(a.market, b.verdict)];
      case 'void':
        return [first, new VoidEv(a.market, b.accept)];
      case 'pause':
        return [first, new PauseEv(a.market, true)];
      case 'fee':
        return [first, new FeeEv(b.bps)];
    }
  }
  toString(): string {
    const b = this.beside;
    const beside =
      b.t === 'order' || b.t === 'same'
        ? `${b.t === 'same' ? 'same market: ' : ''}${withText(b.spec)}`
        : b.t === 'resolve'
          ? `resolve ${b.verdict}`
          : b.t === 'void'
            ? `void${b.accept ? ' accepting a shortfall' : ''}`
            : b.t === 'fee'
              ? `fee ${b.bps}`
              : b.t;
    return `together: [${withText(this.first)}] and [${beside}]`;
  }
}

class EndCmd extends StepCommand {
  constructor(
    readonly end: { t: 'resolve'; market: number; verdict: Side } | { t: 'void'; market: number; accept: boolean },
  ) {
    super();
  }
  events(w: World): Ev[] {
    const market = this.end.market % w.model.markets.length;
    return [this.end.t === 'resolve' ? new ResolveEv(market, this.end.verdict) : new VoidEv(market, this.end.accept)];
  }
  toString(): string {
    return this.end.t === 'resolve'
      ? `resolve m${this.end.market} ${this.end.verdict}`
      : `void m${this.end.market}${this.end.accept ? ' accepting a shortfall' : ''}`;
  }
}

class PauseCmd extends StepCommand {
  constructor(
    readonly market: number,
    readonly pause: boolean,
  ) {
    super();
  }
  events(w: World): Ev[] {
    return [new PauseEv(this.market % w.model.markets.length, this.pause)];
  }
  toString(): string {
    return `${this.pause ? 'pause' : 'resume'} m${this.market}`;
  }
}

class SettingCmd extends StepCommand {
  constructor(
    readonly what: 'fee' | 'share',
    readonly bps: number,
  ) {
    super();
  }
  events(): Ev[] {
    return [this.what === 'fee' ? new FeeEv(this.bps) : new ShareEv(this.bps)];
  }
  toString(): string {
    return `set the ${this.what} to ${this.bps} bps`;
  }
}

class BanCmd extends StepCommand {
  constructor(readonly who: number) {
    super();
  }
  events(w: World): Ev[] {
    const trader = `t${this.who % w.traders.length}`;
    return [new BanEv(trader, !w.model.banned.has(trader))];
  }
  toString(): string {
    return `ban or unban t${this.who}`;
  }
}

class OpenCmd extends StepCommand {
  constructor(
    readonly who: number,
    readonly maker: number,
    readonly units: number,
  ) {
    super();
  }
  events(w: World): Ev[] {
    const types = makerTypes();
    return [new OpenEv(this.who % w.traders.length, types[this.maker % types.length], this.units)];
  }
  toString(): string {
    return `t${this.who} opens a market, maker #${this.maker}, ${this.units} collateral`;
  }
}

/** A retry of an order that went through with a key, or the same key for another size (`idempotency_conflict`). */
class RetryCmd extends StepCommand {
  constructor(
    readonly pick: number,
    readonly conflict: boolean,
  ) {
    super();
  }
  check(model: Readonly<Model>): boolean {
    return model.keys.size > 0;
  }
  events(w: World): Ev[] {
    const keys = [...w.model.keys].sort(([a], [b]) => (a < b ? -1 : 1));
    if (keys.length === 0) return [];
    const [id, known] = keys[this.pick % keys.length];
    const [trader, key] = id.split('|');
    const shares = this.conflict ? known.shares + (known.shares > 0n ? 1n : -1n) : known.shares;
    return [
      new TradeEv(
        { trader, market: known.market, side: known.side, shares, maxCost: NO_LIMIT, key },
        this.conflict ? 'conflict' : 'retry',
      ),
    ];
  }
  override async run(_model: Model, w: World): Promise<void> {
    const events = this.events(w);
    if (events.length > 0) await step(w, events);
  }
  toString(): string {
    return `${this.conflict ? 'the key of an order #' : 'retry order #'}${this.pick}${this.conflict ? ' for another size' : ''}`;
  }
}

const beside: fc.Arbitrary<Beside> = fc.oneof(
  { weight: 4, arbitrary: tradeSpec.map((spec): Beside => ({ t: 'order', spec })) },
  { weight: 6, arbitrary: tradeSpec.map((spec): Beside => ({ t: 'same', spec })) },
  { weight: 2, arbitrary: fc.constant<Beside>({ t: 'retry' }) },
  { weight: 2, arbitrary: side.map((verdict): Beside => ({ t: 'resolve', verdict })) },
  { weight: 1, arbitrary: fc.boolean().map((accept): Beside => ({ t: 'void', accept })) },
  { weight: 1, arbitrary: fc.constant<Beside>({ t: 'pause' }) },
  { weight: 1, arbitrary: fc.constantFrom(0, 1, 100, 500).map((bps): Beside => ({ t: 'fee', bps })) },
);

/** The commands a run draws from, with the weights of what happens most. */
export function commandArbitraries(): fc.Arbitrary<Cmd>[] {
  const nat = fc.nat();
  return [
    fc.oneof(
      { weight: 16, arbitrary: tradeSpec.map((spec): Cmd => new TradeCmd(spec)) },
      {
        weight: 5,
        arbitrary: fc.tuple(tradeSpec, beside).map(([first, b]): Cmd => new ConcurrentCmd(first, b)),
      },
      {
        weight: 2,
        arbitrary: fc.tuple(nat, side).map(([market, verdict]): Cmd => new EndCmd({ t: 'resolve', market, verdict })),
      },
      {
        weight: 1,
        arbitrary: fc
          .tuple(nat, fc.boolean())
          .map(([market, accept]): Cmd => new EndCmd({ t: 'void', market, accept })),
      },
      { weight: 1, arbitrary: fc.tuple(nat, fc.boolean()).map(([market, pause]): Cmd => new PauseCmd(market, pause)) },
      {
        weight: 1,
        arbitrary: fc
          .tuple(
            fc.constantFrom<'fee' | 'share'>('fee', 'fee', 'share'),
            fc.constantFrom(0, 1, 37, 100, 500, 2500, 5000),
          )
          .map(([what, bps]): Cmd => new SettingCmd(what, what === 'fee' ? Math.min(bps, 500) : Math.min(bps, 5000))),
      },
      { weight: 1, arbitrary: nat.map((who): Cmd => new BanCmd(who)) },
      {
        weight: 1,
        arbitrary: fc
          .tuple(nat, nat, fc.constantFrom(100, 150, 300))
          .map(([who, maker, units]): Cmd => new OpenCmd(who, maker, units)),
      },
      {
        weight: 3,
        arbitrary: fc.tuple(nat, fc.boolean()).map(([pick, conflict]): Cmd => new RetryCmd(pick, conflict)),
      },
    ),
    ...featureCommands(),
  ];
}
