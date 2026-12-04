import {
  OPENING,
  bForCollateral,
  boundaryPositions,
  buildBook,
  lossMicro,
  maxLossMicro,
  quote,
  reach,
  reserveMicro,
  roundTripCost,
  type Book,
  type BookState,
  type Level,
} from '@/lib/book';
import { cost as lmsrCost, costToTrade, sharesForCost } from '@/lib/lmsr';
import { costToMicro, sharesToMicro } from '@/lib/money';

/**
 * A deterministic simulation of the book (`lib/book.ts`) against the LMSR (issue #219, `specs/market-maker.md`, sections
 * 3, 5 and 9 steps 5 to 7). Pure TypeScript on the pure modules: no database, no network, no clock. Everything is a
 * function of a seed, so every number a run prints can be reproduced from the seed it prints.
 *
 * The model, in the words of the spec: the maker's own standing offers are the book, a price level is a level, a place
 * where the book's cash equals the LMSR's is a level boundary.
 *
 * Two kinds of run, which share the traders:
 *
 * - **Shadow** (scenarios 1, 2 and 4): the traders trade against the LMSR, as they do today. Every fill is then priced
 *   again by a book (or by several, with different level spacings) from the same position, and the two charges are
 *   compared. The LMSR path does not depend on the book, so one stream of fills serves every spacing.
 * - **Book as the maker** (scenario 3): the market opens with the book, `markets.maker = 'book'` (#410), and a fee (#408)
 *   is charged on every fill. The traders see the curve's price, as the spec says (5: the shown price stays the mid).
 *
 * Traders: noise traders with log-normal sizes, informed traders with a private probability (a noisy version of the
 * market's true probability, which also draws the outcome), momentum chasers, and a pair of accounts of one owner that
 * wash against the maker. An account never holds YES and NO together (a pair is redeemed at exactly 1, #218), never
 * sells what it does not hold, and never spends what it does not have.
 */

// ---------------------------------------------------------------------------
// units and small helpers
// ---------------------------------------------------------------------------

const CREDIT = 1_000_000n;
/** The default collateral, `K = 100` credits (`b = K / ln 2 = 144.27` credits). */
export const COLLATERAL_MICRO = 100n * CREDIT;
/** What a new account holds (`STARTING_BALANCE_MICRO`). */
const START_CASH = 1000n * CREDIT;
/** The last level boundary above 50%, and mirrored below: the spec's 99%. */
export const TOP = 0.99;
/** A fill worth less than this (0.01 credit) is left out of the basis-point statistics: the ratio of two dust numbers. */
const MIN_VALUE_MICRO = 10_000;

const logistic = (x: number): number => 1 / (1 + Math.exp(-x));
const logit = (p: number): number => Math.log(p / (1 - p));
const absBig = (x: bigint): bigint => (x < 0n ? -x : x);
const minBig = (x: bigint, y: bigint): bigint => (x < y ? x : y);
const maxBig = (x: bigint, y: bigint): bigint => (x > y ? x : y);
const credits = (micro: bigint): number => Number(micro) / 1e6;

// ---------------------------------------------------------------------------
// the random numbers
// ---------------------------------------------------------------------------

export interface Rng {
  /** Uniform in [0, 1). */
  next(): number;
  /** Standard normal (Box-Muller). */
  normal(): number;
  /** `median · e^{σ·N(0,1)}`. */
  logNormal(median: number, sigma: number): number;
  /** An integer in 0 ... n-1. */
  int(n: number): number;
  chance(p: number): boolean;
}

/** mulberry32: a 32-bit seeded generator, the same on every machine. */
export function makeRng(seed: number): Rng {
  let a = seed >>> 0;
  let spare: number | null = null;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = (): number => {
    if (spare !== null) {
      const z = spare;
      spare = null;
      return z;
    }
    const u = 1 - next();
    const v = next();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
  return {
    next,
    normal,
    logNormal: (median, sigma) => median * Math.exp(sigma * normal()),
    int: (n) => Math.floor(next() * n),
    chance: (p) => next() < p,
  };
}

/**
 * A seed for one named part of a run. `(seed, tag, index)` always gives the same number, so market `i` is the same
 * market whatever `--markets` is, and the setup of a market is the same whatever fee it is traded under.
 */
export function subSeed(seed: number, tag: string, index = 0): number {
  let h = 2166136261;
  for (let i = 0; i < tag.length; i += 1) h = Math.imul(h ^ tag.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (seed >>> 0), 0x9e3779b1);
  h = Math.imul(h ^ (index >>> 0), 0x85ebca6b);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// statistics
// ---------------------------------------------------------------------------

export interface Summary {
  n: number;
  mean: number;
  p50: number;
  p99: number;
  p999: number;
  max: number;
  min: number;
}

/** Nearest-rank percentile of an ascending array. */
export function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

export function summarize(values: readonly number[]): Summary {
  const sorted = [...values].sort((x, y) => x - y);
  const n = sorted.length;
  const mean = n === 0 ? 0 : sorted.reduce((s, x) => s + x, 0) / n;
  return {
    n,
    mean,
    p50: percentile(sorted, 0.5),
    p99: percentile(sorted, 0.99),
    p999: percentile(sorted, 0.999),
    max: n === 0 ? 0 : sorted[n - 1],
    min: n === 0 ? 0 : sorted[0],
  };
}

// ---------------------------------------------------------------------------
// the fee (#408): a copy of `tradeFeeMicro` in `lib/fee.ts`
// ---------------------------------------------------------------------------

/**
 * The fee of a trade, `ceil(f · min(a, 1 − a) · shares)` in micro-units, `f = bps / 10000`, `a` the average price:
 * the same integer formula as `tradeFeeMicro` in `lib/fee.ts` (#408, the form (B) of the spec's section 5). It is copied
 * here because this branch is cut before that file; once this is rebased on main, import it. Charged on top of a buy's
 * cost and out of a sale's proceeds, never more than the cash.
 */
export function feeMicro(sharesMicro: bigint, costMicro: bigint, feeBps: number): bigint {
  if (feeBps === 0) return 0n;
  const shares = absBig(sharesMicro);
  const cash = absBig(costMicro);
  const base = minBig(cash, shares - cash);
  if (base <= 0n) return 0n;
  const fee = (BigInt(feeBps) * base + 9_999n) / 10_000n;
  return minBig(fee, cash);
}

/** What the creator is paid back out of the pot (#408, `creatorPayout` at a share of 0): the loss, up to the pot. */
export function repaidMicro(lossMicroNow: bigint, potMicro: bigint): bigint {
  return minBig(potMicro, maxBig(0n, lossMicroNow));
}

// ---------------------------------------------------------------------------
// levels: the spacings under test
// ---------------------------------------------------------------------------

/** A spacing: the level boundaries above 50% as prices, ascending, the last one the cut (the book mirrors them). */
export interface Spacing {
  id: string;
  label: string;
  prices: readonly number[];
  /** The step in price, for a uniform spacing. */
  step?: number;
}

/** Prices `0.5 + j·step` below the cut, then the cut itself (the last level can be shorter). */
export function uniformPrices(step: number, top = TOP): number[] {
  const out: number[] = [];
  for (let j = 1; 0.5 + j * step < top - 1e-9; j += 1) out.push(0.5 + j * step);
  out.push(top);
  return out;
}

/** `n` level boundaries equally spaced in the log-odds, `logit p`: equal levels in shares. */
export function logitPrices(n: number, top = TOP): number[] {
  const out: number[] = [];
  for (let j = 1; j < n; j += 1) out.push(logistic((j * logit(top)) / n));
  out.push(top);
  return out;
}

/**
 * `n` level boundaries equally spaced in `asin(√p)`. The chord gap of a level is about `b·Δp² / (8·p·(1−p))`, so this
 * spacing makes the largest gap of every level the same.
 */
export function arcsinePrices(n: number, top = TOP): number[] {
  const from = Math.PI / 4;
  const to = Math.asin(Math.sqrt(top));
  const out: number[] = [];
  for (let j = 1; j < n; j += 1) out.push(Math.sin(from + ((to - from) * j) / n) ** 2);
  out.push(top);
  return out;
}

/**
 * `n` level boundaries equally spaced in the log of the cheaper price, `1 − p`: every level is the same fraction of
 * the price of the outcome that costs least there. A fill inside a level pays its average price, which is off the
 * curve's by up to half the level, so this spacing makes the relative error the same at every price.
 */
export function geometricPrices(n: number, top = TOP): number[] {
  const out: number[] = [];
  const ratio = (1 - top) / 0.5;
  for (let j = 1; j < n; j += 1) out.push(1 - 0.5 * ratio ** (j / n));
  out.push(top);
  return out;
}

/**
 * The book through level boundaries given as prices: `lib/book.ts`'s `buildBook`, for any spacing. The same arithmetic, so
 * that for the prices `0.5 + j·0.01` it is that book (a test says so). A level's size is the distance between two level
 * boundaries `d_j = round(b·logit p_j)` and its cost the difference of the cash `⌈F(d_j) − F(0)⌉` there.
 */
export function boundaryBook(b: number, prices: readonly number[]): Book {
  const opening = lmsrCost([0, 0], b);
  const levels: Level[] = [];
  let boundary = 0n;
  let cash = 0n;
  for (const p of prices) {
    const position = Math.round(b * Math.log(p / (1 - p)));
    const size = BigInt(position) - boundary;
    if (size < 1n) throw new RangeError(`sim-book: a level would hold no share at p = ${p}`);
    const cashHere = costToMicro(lmsrCost([position, 0], b) - opening);
    levels.push({ size, cost: cashHere - cash });
    boundary += size;
    cash = cashHere;
  }
  return { b, up: levels, down: levels };
}

/** The spacings of scenario 2: uniform in price (the spec's), and three alternatives with the same level counts. */
export function standardSpacings(): Spacing[] {
  const out: Spacing[] = [];
  for (const [id, step] of [
    ['price 5%', 0.05],
    ['price 2%', 0.02],
    ['price 1%', 0.01],
    ['price 0.5%', 0.005],
    ['price 0.25%', 0.0025],
    ['price 0.2%', 0.002],
    ['price 0.15%', 0.0015],
    ['price 0.1%', 0.001],
  ] as const) {
    out.push({ id, label: id, prices: uniformPrices(step), step });
  }
  for (const n of [49, 98, 196]) {
    out.push({ id: `logit ${n}`, label: `equal shares, ${n} levels`, prices: logitPrices(n) });
    out.push({ id: `arcsine ${n}`, label: `equal chord gap, ${n} levels`, prices: arcsinePrices(n) });
    out.push({ id: `geometric ${n}`, label: `equal relative step, ${n} levels`, prices: geometricPrices(n) });
  }
  return out;
}

/**
 * The largest chord gap of a book, in micro-units: `s²·p(1−p)/(8b)` for the level of `s` shares at the price `p` of its
 * middle (3.2), the most the book's cash can exceed the LMSR's between two level boundaries. An approximation, close
 * to exact for levels as thin as these.
 */
export function worstChordGapMicro(book: Book): number {
  let worst = 0;
  let at = 0;
  for (const level of book.up) {
    const size = Number(level.size);
    const p = logistic((at + size / 2) / book.b);
    worst = Math.max(worst, (size * size * p * (1 - p)) / (8 * book.b));
    at += size;
  }
  return worst;
}

/** The LMSR's cash for the position `d` with pairs set aside, `F(|d|) − F(0)`, in floats. */
export function lmsrCashAt(b: number, d: bigint): number {
  return lmsrCost([Number(absBig(d)), 0], b) - lmsrCost([0, 0], b);
}

/** What the maker loses if `yes` wins: what it pays for the position, less its cash (negative: it is ahead). */
export function lossOn(state: BookState, yes: boolean): bigint {
  return (yes ? maxBig(state.d, 0n) : maxBig(-state.d, 0n)) - state.cash;
}

/** The number of levels a move of the position from `from` to `to` takes a piece of (0 for no move). */
export function levelsTouched(boundaries: readonly number[], from: number, to: number): number {
  if (from === to) return 0;
  const low = Math.min(from, to);
  const high = Math.max(from, to);
  // Boundaries strictly inside (low, high): the first one above `low` up to the first one at or above `high`.
  const firstAbove = (x: number): number => {
    let lo = 0;
    let hi = boundaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (boundaries[mid] > x) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  const firstAtOrAbove = (x: number): number => {
    let lo = 0;
    let hi = boundaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (boundaries[mid] >= x) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  return firstAtOrAbove(high) - firstAbove(low) + 1;
}

// ---------------------------------------------------------------------------
// makers: the LMSR as it is today, and the book
// ---------------------------------------------------------------------------

export interface Maker {
  readonly b: number;
  /** The position: YES shares sold net of NO (pairs redeemed). */
  readonly d: bigint;
  /** The curve's YES price, which is the price shown. */
  priceYes(): number;
  /** What an order costs (negative: it pays), signed shares, without filling it. */
  quoteCost(index: number, shares: bigint): bigint;
  /** Fills the order; returns its cost. */
  fill(index: number, shares: bigint): bigint;
  /** How many shares more can be bought or sold: the book ends at its last level, the LMSR here is cut with it. */
  room(index: number, action: 'buy' | 'sell'): bigint;
  /** The cash the book holds, `null` for the LMSR. */
  readonly state: BookState | null;
}

function roomOf(limit: { up: bigint; down: bigint }, d: bigint, index: number, action: 'buy' | 'sell'): bigint {
  const movesUp = (index === 0) === (action === 'buy');
  return maxBig(0n, movesUp ? limit.up - d : d + limit.down);
}

/** What `lib/lmsr.ts` charges, rounded as the engine's LMSR maker does (`costToMicro`): the real maker today. */
export function lmsrCharge(b: number, d: bigint, index: number, sharesMicro: bigint): bigint {
  const q = d >= 0n ? [Number(d), 0] : [0, Number(-d)];
  return costToMicro(costToTrade(q, index, Number(sharesMicro), b));
}

export class LmsrMaker implements Maker {
  d = 0n;
  readonly state = null;
  constructor(
    readonly b: number,
    private readonly limit: { up: bigint; down: bigint },
  ) {}
  priceYes(): number {
    return logistic(Number(this.d) / this.b);
  }
  quoteCost(index: number, shares: bigint): bigint {
    return lmsrCharge(this.b, this.d, index, shares);
  }
  fill(index: number, shares: bigint): bigint {
    const c = this.quoteCost(index, shares);
    this.d += index === 0 ? shares : -shares;
    return c;
  }
  room(index: number, action: 'buy' | 'sell'): bigint {
    return roomOf(this.limit, this.d, index, action);
  }
}

export class BookMaker implements Maker {
  state: BookState = OPENING;
  private readonly limit: { up: bigint; down: bigint };
  constructor(private readonly book: Book) {
    this.limit = reach(book);
  }
  get b(): number {
    return this.book.b;
  }
  get d(): bigint {
    return this.state.d;
  }
  priceYes(): number {
    return logistic(Number(this.state.d) / this.book.b);
  }
  quoteCost(index: number, shares: bigint): bigint {
    return quote(this.book, this.state, index, shares).costMicro;
  }
  fill(index: number, shares: bigint): bigint {
    const q = quote(this.book, this.state, index, shares);
    this.state = q.state;
    return q.costMicro;
  }
  room(index: number, action: 'buy' | 'sell'): bigint {
    return roomOf(this.limit, this.state.d, index, action);
  }
}

// ---------------------------------------------------------------------------
// the traders and one market's run
// ---------------------------------------------------------------------------

export type Kind = 'noise' | 'informed' | 'momentum' | 'wash';
export const KINDS: readonly Kind[] = ['noise', 'informed', 'momentum', 'wash'];

export interface FillRecord {
  /** 0 = YES, 1 = NO. */
  index: number;
  /** Signed: negative is a sale. */
  shares: bigint;
  /** What the maker charged: negative is proceeds. */
  cost: bigint;
  fee: bigint;
  kind: Kind;
}

export interface KindTotals {
  accounts: number;
  pnl: bigint;
  /** The same, settled at the true probability instead of the drawn outcome: the luck of the outcome taken out. */
  expectedPnl: bigint;
  fees: bigint;
  volume: bigint;
}

export interface RunSpec {
  /** Stop once the volume (cash of all fills, fees apart) is this many times the collateral. */
  turnover: number;
  feeBps: number;
  /** Include the pair of accounts that wash against the maker. */
  wash: boolean;
  /** How far an informed trader moves the price toward its view in one order, 0 to 1 (default one half). */
  informedStep?: number;
}

export interface MarketRun {
  b: number;
  pTrue: number;
  outcomeYes: boolean;
  fills: FillRecord[];
  volume: bigint;
  pot: bigint;
  /** The maker's loss when the market resolves, outside the collateral: what it pays less what it holds. Negative: a gain. */
  loss: bigint;
  /** The position at the end. */
  d: bigint;
  /** With a book as the maker: its own `lossOn` less `loss` (0 when the money adds up); `null` for the LMSR. */
  conservation: bigint | null;
  byKind: Record<Kind, KindTotals>;
}

interface Account {
  kind: Kind;
  cash: bigint;
  /** YES held less NO held. */
  pos: bigint;
  pi: number;
  fees: bigint;
  volume: bigint;
}

/** The price at which one more share of an outcome with this belief has no edge, fee included (form (B)). */
export function breakEven(belief: number, f: number): number {
  const lower = belief / (1 + f);
  return lower <= 0.5 ? lower : (belief - f) / (1 - f);
}

const WEIGHTS: Record<Kind, number> = { noise: 0.55, informed: 0.2, momentum: 0.15, wash: 0.1 };

/** Shares that a spend of `spend` credits buys now. */
function sharesForSpend(maker: Maker, index: number, spend: number): bigint {
  const q = maker.d >= 0n ? [Number(maker.d), 0] : [0, Number(-maker.d)];
  return sharesToMicro(sharesForCost(q, index, spend * 1e6, maker.b));
}

/**
 * One market from open to resolve. `setup` and `ticks` are separate random streams: the market's true probability,
 * the outcome and every trader's private view come from the first, so the same seed gives the same market under any fee
 * (a paired comparison), and the traders' choices come from the second.
 */
export function runMarket(seed: number, spec: RunSpec, maker: Maker): MarketRun {
  const setup = makeRng(subSeed(seed, 'setup'));
  const ticks = makeRng(subSeed(seed, 'ticks'));
  const { b } = maker;
  const feeRate = spec.feeBps / 10_000;
  const target = BigInt(Math.round(spec.turnover * Number(COLLATERAL_MICRO)));

  // What is true, and who knows how much of it.
  const pTrue = logistic(setup.normal() * 1.5);
  const outcomeYes = setup.chance(pTrue);
  const accounts: Account[] = [];
  const add = (kind: Kind, pi = 0.5): Account => {
    const a: Account = { kind, cash: START_CASH, pos: 0n, pi, fees: 0n, volume: 0n };
    accounts.push(a);
    return a;
  };
  const noise = Array.from({ length: 20 }, () => add('noise'));
  const informed = Array.from({ length: 6 }, () => add('informed', logistic(logit(pTrue) + 0.7 * setup.normal())));
  const momentum = Array.from({ length: 6 }, () => add('momentum'));
  const washA = spec.wash ? add('wash') : null;
  const washB = spec.wash ? add('wash') : null;

  const fills: FillRecord[] = [];
  let volume = 0n;
  let pot = 0n;
  const history: number[] = [0.5];

  /** One order of one account; returns the shares filled (0 when refused). The rules of the engine, in short. */
  const exec = (account: Account, index: number, signed: bigint): bigint => {
    if (signed === 0n) return 0n;
    const buy = signed > 0n;
    let n = absBig(signed);
    n = minBig(n, maker.room(index, buy ? 'buy' : 'sell'));
    if (!buy) n = minBig(n, absBig(index === 0 ? maxBig(account.pos, 0n) : maxBig(-account.pos, 0n)));
    if (n <= 0n) return 0n;
    const shares = buy ? n : -n;
    const cost = maker.quoteCost(index, shares);
    // The engine refuses a trade that would cost nothing.
    if (cost === 0n) return 0n;
    const fee = feeMicro(shares, cost, spec.feeBps);
    if (buy && cost + fee > account.cash) return 0n;
    maker.fill(index, shares);
    if (buy) {
      // Buying the side opposite to one held: the pairs are redeemed at exactly 1 each (#218).
      const opposite = index === 0 ? maxBig(-account.pos, 0n) : maxBig(account.pos, 0n);
      account.cash += minBig(n, opposite) - cost - fee;
    } else {
      account.cash += -cost - fee;
    }
    account.pos += index === 0 ? shares : -shares;
    account.fees += fee;
    account.volume += absBig(cost);
    pot += fee;
    volume += absBig(cost);
    fills.push({ index, shares, cost, fee, kind: account.kind });
    history.push(maker.priceYes());
    return n;
  };

  const pick = (list: readonly Account[]): Account => list[ticks.int(list.length)];
  const affordable = (account: Account, spend: number): number =>
    Math.max(0.1, Math.min(spend, 0.3 * credits(account.cash)));
  const totalWeight = WEIGHTS.noise + WEIGHTS.informed + WEIGHTS.momentum + (spec.wash ? WEIGHTS.wash : 0);

  let washOpen = false;
  for (let tick = 0; tick < 100_000 && volume < target; tick += 1) {
    let r = ticks.next() * totalWeight;
    if ((r -= WEIGHTS.noise) < 0) {
      // Noise: a random side with a log-normal size, now and then a sale of part of what it holds.
      const account = pick(noise);
      if (account.pos !== 0n && ticks.chance(0.3)) {
        const held = absBig(account.pos);
        const part = BigInt(Math.floor(Number(held) * (0.25 + 0.75 * ticks.next())));
        exec(account, account.pos > 0n ? 0 : 1, -part);
      } else {
        const index = ticks.chance(0.5) ? 0 : 1;
        exec(account, index, sharesForSpend(maker, index, affordable(account, ticks.logNormal(3, 1.1))));
      }
    } else if ((r -= WEIGHTS.informed) < 0) {
      // Informed: moves the price part of the way (half, by default) to the point where its view has no edge left after the fee; sells what it
      // holds of the other side first (buying YES while holding NO is the same trade, #218).
      const account = pick(informed);
      if (!ticks.chance(0.6)) continue;
      const p = maker.priceYes();
      const wantYes = account.pi > p;
      const price = wantYes ? p : 1 - p;
      const goal = breakEven(wantYes ? account.pi : 1 - account.pi, feeRate);
      if (goal <= price + 0.005) continue;
      const shares = sharesToMicro((spec.informedStep ?? 0.5) * b * (logit(goal) - logit(price)));
      const against = wantYes ? maxBig(-account.pos, 0n) : maxBig(account.pos, 0n);
      if (against > 0n) exec(account, wantYes ? 1 : 0, -minBig(shares, against));
      else exec(account, wantYes ? 0 : 1, shares);
    } else if ((r -= WEIGHTS.momentum) < 0) {
      // Momentum: follows the last ten fills' move, when it is over a point.
      const account = pick(momentum);
      const now = history[history.length - 1];
      const before = history[Math.max(0, history.length - 11)];
      if (Math.abs(now - before) < 0.01) continue;
      const index = now > before ? 0 : 1;
      exec(account, index, sharesForSpend(maker, index, affordable(account, ticks.logNormal(4, 0.9))));
    } else if (washA && washB) {
      // The pair of accounts of one owner: A buys YES and B buys the same number of NO (the price ends where it began),
      // and later they sell back. A complete set is worth exactly 1, so what they lose is the fee and nothing else.
      if (!washOpen) {
        const n = exec(washA, 0, sharesForSpend(maker, 0, affordable(washA, ticks.logNormal(5, 0.7))));
        if (n > 0n) {
          exec(washB, 1, n);
          washOpen = true;
        }
      } else if (ticks.chance(0.7)) {
        exec(washA, 0, -maxBig(washA.pos, 0n));
        exec(washB, 1, -maxBig(-washB.pos, 0n));
        washOpen = false;
      }
    }
  }

  // Resolve: a winning share pays 1.
  const byKind: Record<Kind, KindTotals> = {
    noise: { accounts: 0, pnl: 0n, expectedPnl: 0n, fees: 0n, volume: 0n },
    informed: { accounts: 0, pnl: 0n, expectedPnl: 0n, fees: 0n, volume: 0n },
    momentum: { accounts: 0, pnl: 0n, expectedPnl: 0n, fees: 0n, volume: 0n },
    wash: { accounts: 0, pnl: 0n, expectedPnl: 0n, fees: 0n, volume: 0n },
  };
  let sumPnl = 0n;
  for (const account of accounts) {
    const winning = outcomeYes ? maxBig(account.pos, 0n) : maxBig(-account.pos, 0n);
    const pnl = account.cash + winning - START_CASH;
    sumPnl += pnl;
    const t = byKind[account.kind];
    t.accounts += 1;
    t.pnl += pnl;
    const share = account.pos > 0n ? pTrue : 1 - pTrue;
    t.expectedPnl += BigInt(Math.round(Number(account.cash) + Number(absBig(account.pos)) * share)) - START_CASH;
    t.fees += account.fees;
    t.volume += account.volume;
  }
  // The accounts' gains are the maker's loss and the fees it took: `Σ pnl + pot = loss`.
  const loss = sumPnl + pot;
  return {
    b,
    pTrue,
    outcomeYes,
    fills,
    volume,
    pot,
    loss,
    d: maker.d,
    conservation: maker.state ? lossOn(maker.state, outcomeYes) - loss : null,
    byKind,
  };
}

// ---------------------------------------------------------------------------
// scenario 1 and 2: the same fills, priced again by a book
// ---------------------------------------------------------------------------

export interface InvariantCounts {
  fills: number;
  /** Book cash below the LMSR's exact cash at the position (should be 0). */
  cashBelowLmsr: number;
  /** The least and the most the book's cash was above the LMSR's, micro-units. */
  minAbove: number;
  maxAbove: number;
  /** Loss above `b·ln 2` (should be 0), and the largest loss seen as a share of that bound. */
  lossAboveBound: number;
  maxLossShare: number;
  roundTrips: number;
  roundTripProfits: number;
  maxRoundTripMicro: bigint;
  reserveChecks: number;
  reserveMismatches: number;
  /** Positions checked at level boundaries for: cash equals the LMSR's integer cost. */
  boundaryChecks: number;
  boundaryMisses: number;
  maxBoundaryMiss: number;
}

export interface ReplayFill {
  gap: number;
  absBp: number;
  value: number;
  levels: number;
}

export interface Replay {
  spacing: Spacing;
  levelsPerSide: number;
  book: Book;
  fills: number;
  counted: ReplayFill[];
  levelsTouched: number[];
  /** Per market, the book's cash above the LMSR's exact cash at the end, micro-units, and the market's volume. */
  endGap: { gap: number; volume: number }[];
  inv: InvariantCounts;
}

function emptyInvariants(): InvariantCounts {
  return {
    fills: 0,
    cashBelowLmsr: 0,
    minAbove: Infinity,
    maxAbove: -Infinity,
    lossAboveBound: 0,
    maxLossShare: 0,
    roundTrips: 0,
    roundTripProfits: 0,
    maxRoundTripMicro: 0n,
    reserveChecks: 0,
    reserveMismatches: 0,
    boundaryChecks: 0,
    boundaryMisses: 0,
    maxBoundaryMiss: 0,
  };
}

/**
 * The reserve by brute force: the loss at every level boundary the book can be taken to from this state (the loss is
 * linear inside a level, so it peaks at one), and at a few positions inside levels, priced through `quote` fill by fill.
 */
function bruteReserve(book: Book, state: BookState, boundaries: readonly bigint[], salt: number): bigint {
  let worst = lossMicro(state);
  const probe = (end: bigint): void => {
    const after = quote(book, state, 0, end - state.d).state;
    if (lossMicro(after) > worst) worst = lossMicro(after);
  };
  for (const end of boundaries) probe(end);
  for (let k = 0; k < 3; k += 1) {
    const j = (salt * 13 + 5 * k) % (boundaries.length - 1);
    probe((boundaries[j] + boundaries[j + 1]) / 2n);
  }
  return worst;
}

/** Walks the book out from its opening position to every level boundary, one order each: cash equals the LMSR's there. */
function boundaryProbe(book: Book, inv: InvariantCounts): void {
  for (const end of boundaryPositions(book)) {
    if (end === 0n) continue;
    const q = quote(book, OPENING, end > 0n ? 0 : 1, absBig(end));
    const miss = Number(q.state.cash) - lmsrCashAt(book.b, end);
    inv.boundaryChecks += 1;
    // The cash at a level boundary is the LMSR's rounded up: above it, by less than one micro-unit.
    if (miss < -1e-3 || miss >= 1) inv.boundaryMisses += 1;
    inv.maxBoundaryMiss = Math.max(inv.maxBoundaryMiss, Math.abs(miss));
  }
}

/**
 * Prices every fill of a set of markets again with `book`, from the same position, and keeps the gap: the book's charge
 * minus what the LMSR charged. With `invariants`, checks the spec's claims after each fill (3.2, 3.4): the book's cash is
 * at least the LMSR's at the position, the loss is at most `b·ln 2`, a round trip never profits, and the reserve is the
 * brute-force worst case. `bookOverride` replaces the book built from the spacing (a test breaks one on purpose to see the
 * checks bite).
 */
export function replay(spacing: Spacing, runs: readonly MarketRun[], invariants: boolean, bookOverride?: Book): Replay {
  const b = runs.length > 0 ? runs[0].b : bForCollateral(COLLATERAL_MICRO);
  const book = bookOverride ?? boundaryBook(b, spacing.prices);
  const boundariesBig = boundaryPositions(book);
  const boundaries = boundariesBig.map(Number);
  const bound = maxLossMicro(b);
  const levelsPerSide = book.up.length;
  const reservePeriod = levelsPerSide <= 100 ? 50 : levelsPerSide <= 200 ? 200 : 1000;
  const inv = emptyInvariants();
  const counted: ReplayFill[] = [];
  const touched: number[] = [];
  const endGap: { gap: number; volume: number }[] = [];
  if (invariants) boundaryProbe(book, inv);

  let ordinal = 0;
  for (const run of runs) {
    let state = OPENING;
    for (const fill of run.fills) {
      ordinal += 1;
      const before = state;
      const q = quote(book, before, fill.index, fill.shares);
      state = q.state;
      const gap = Number(q.costMicro - fill.cost);
      const value = Number(absBig(fill.cost));
      const levels = levelsTouched(boundaries, Number(before.d), Number(state.d));
      touched.push(levels);
      if (value >= MIN_VALUE_MICRO) counted.push({ gap, absBp: (Math.abs(gap) / value) * 1e4, value, levels });
      if (invariants) {
        inv.fills += 1;
        const above = Number(state.cash) - lmsrCashAt(b, state.d);
        inv.minAbove = Math.min(inv.minAbove, above);
        inv.maxAbove = Math.max(inv.maxAbove, above);
        if (above < -1e-3) inv.cashBelowLmsr += 1;
        const loss = lossMicro(state);
        if (loss > bound) inv.lossAboveBound += 1;
        inv.maxLossShare = Math.max(inv.maxLossShare, Number(loss) / Number(bound));
        if (ordinal % 5 === 0) {
          const trip = roundTripCost(book, before, fill.index, fill.shares);
          inv.roundTrips += 1;
          if (trip < 0n) inv.roundTripProfits += 1;
          if (trip > inv.maxRoundTripMicro) inv.maxRoundTripMicro = trip;
        }
        if (ordinal % reservePeriod === 0) {
          inv.reserveChecks += 1;
          if (reserveMicro(book, state) !== bruteReserve(book, state, boundariesBig, ordinal))
            inv.reserveMismatches += 1;
        }
      }
    }
    endGap.push({ gap: Number(state.cash) - lmsrCashAt(b, state.d), volume: Number(run.volume) });
  }
  return { spacing, levelsPerSide, book, fills: ordinal, counted, levelsTouched: touched, endGap, inv };
}

// ---------------------------------------------------------------------------
// the markets of scenarios 1, 2 and 4, and of scenario 3
// ---------------------------------------------------------------------------

/** The reach (position of the last level boundary), the same for every spacing, since all are cut at 99%. */
function reachLimit(b: number): { up: bigint; down: bigint } {
  return reach(buildBook(b));
}

/**
 * The markets of the shadow scenarios: turnover log-uniform from 0.1 to 50 times the collateral, the LMSR as the maker, no fee.
 * `informedStep` is how far an informed trader moves the price toward its view in one order (scenario 4 varies it).
 */
export function shadowMarkets(seed: number, markets: number, scale: number, informedStep = 0.5): MarketRun[] {
  const b = bForCollateral(COLLATERAL_MICRO);
  const limit = reachLimit(b);
  const runs: MarketRun[] = [];
  for (let i = 0; i < markets; i += 1) {
    const turnover = scale * 10 ** (-1 + 2.7 * makeRng(subSeed(seed, 'turnover', i)).next());
    runs.push(
      runMarket(subSeed(seed, 'shadow', i), { turnover, feeBps: 0, wash: true, informedStep }, new LmsrMaker(b, limit)),
    );
  }
  return runs;
}

export const PRESETS = [
  { id: 'low', turnover: 0.1 },
  { id: 'medium', turnover: 2 },
  { id: 'high', turnover: 20 },
  { id: 'churn', turnover: 200 },
] as const;
export type PresetId = (typeof PRESETS)[number]['id'];

/** How many markets each preset runs, for `markets` markets in all: the long ones are few. */
export function presetMarkets(id: PresetId, markets: number): number {
  const count = { low: markets, medium: markets, high: Math.ceil(markets / 4), churn: Math.ceil(markets / 10) }[id];
  return Math.max(1, count);
}

/** Markets traded against the book under a fee. The same seed and index give the same market at every fee. */
export function bookMarkets(
  seed: number,
  preset: PresetId,
  markets: number,
  feeBps: number,
  scale: number,
  wash: boolean,
): MarketRun[] {
  const b = bForCollateral(COLLATERAL_MICRO);
  const book = boundaryBook(b, uniformPrices(0.01));
  const turnover = scale * (PRESETS.find((p) => p.id === preset)?.turnover ?? 1);
  const runs: MarketRun[] = [];
  for (let i = 0; i < presetMarkets(preset, markets); i += 1) {
    runs.push(
      runMarket(
        subSeed(seed, `fee-${preset}${wash ? '-wash' : ''}`, i),
        { turnover, feeBps, wash },
        new BookMaker(book),
      ),
    );
  }
  return runs;
}

// ---------------------------------------------------------------------------
// scenario 3: repayment, the honest round trip, washing
// ---------------------------------------------------------------------------

export interface RepaymentCell {
  preset: PresetId;
  feeBps: number;
  markets: number;
  /** Mean volume / K. */
  turnover: number;
  fills: number;
  /** Fees over volume, in basis points. */
  effectiveBps: number;
  /** Mean pot as a share of K. */
  potShare: number;
  /** Share of markets that ended with a loss, and the mean loss of those as a share of K. */
  lossMarkets: number;
  meanLossShare: number;
  /** Fees that repaid a loss over the losses of all markets that had one. */
  repaid: number;
  /** Share of the loss-making markets whose loss was repaid in full. */
  fullyRepaid: number;
  /** Largest `|lossOn − loss|` over the markets: 0 when the money adds up. */
  conservationMiss: bigint;
}

export function repaymentCell(preset: PresetId, feeBps: number, runs: readonly MarketRun[]): RepaymentCell {
  let volume = 0;
  let pot = 0;
  let fills = 0;
  let lossMarkets = 0;
  let lossSum = 0;
  let repaidSum = 0;
  let full = 0;
  let miss = 0n;
  const K = Number(COLLATERAL_MICRO);
  for (const run of runs) {
    volume += Number(run.volume);
    pot += Number(run.pot);
    fills += run.fills.length;
    if (run.loss > 0n) {
      lossMarkets += 1;
      lossSum += Number(run.loss);
      const repaid = repaidMicro(run.loss, run.pot);
      repaidSum += Number(repaid);
      if (repaid === run.loss) full += 1;
    }
    if (run.conservation !== null && absBig(run.conservation) > miss) miss = absBig(run.conservation);
  }
  const n = Math.max(1, runs.length);
  return {
    preset,
    feeBps,
    markets: runs.length,
    turnover: volume / n / K,
    fills: fills / n,
    effectiveBps: volume === 0 ? 0 : (pot / volume) * 1e4,
    potShare: pot / n / K,
    lossMarkets: lossMarkets / n,
    meanLossShare: lossMarkets === 0 ? 0 : lossSum / lossMarkets / K,
    repaid: lossSum === 0 ? 0 : repaidSum / lossSum,
    fullyRepaid: lossMarkets === 0 ? 0 : full / lossMarkets,
    conservationMiss: miss,
  };
}

export interface NeededCell {
  feeBps: number;
  lossMarkets: number;
  /** The volume / K at which the fees would repay each market's loss, at the rate that market paid: median and 90th percentile. */
  median: number;
  p90: number;
  /** The volume / K the effective fee rate needs to repay all of K: volume over fees. */
  fullK: number;
}

/**
 * The volume that the fees need to repay the loss of each loss-making market, at the fee rate that market paid: the
 * fees grow in proportion to the volume, so it is `volume · loss / pot`, read off the run and not cut short by it.
 */
export function neededCell(feeBps: number, runs: readonly MarketRun[]): NeededCell {
  const needed: number[] = [];
  let volume = 0;
  let pot = 0;
  const K = credits(COLLATERAL_MICRO);
  for (const run of runs) {
    volume += Number(run.volume);
    pot += Number(run.pot);
    if (run.loss > 0n && run.pot > 0n) needed.push((credits(run.volume) * Number(run.loss)) / Number(run.pot) / K);
  }
  const sorted = needed.sort((x, y) => x - y);
  return {
    feeBps,
    lossMarkets: sorted.length,
    median: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    fullK: pot === 0 ? Infinity : volume / pot,
  };
}

export interface WashCell {
  feeBps: number;
  markets: number;
  /** Fees paid by the pair per 10,000 of its own volume: basis points. */
  feeBpsOfVolume: number;
  /** The pair's net result per market, credits (fees plus rounding, and nothing else: a complete set is worth 1). */
  meanPnl: number;
  /** Markets in which the pair gained (at fee 0 rounding only ever favours the maker: should be 0). */
  gains: number;
  /** What a creator that washes in its own market gets back of the fees: the extra repaid with them in the pot. */
  creatorRefund: number;
  /** The wash volume the 1,000-credit grant of one account pays for, in credits: the grant over the fee rate. */
  grantVolume: number;
}

export function washCell(feeBps: number, runs: readonly MarketRun[]): WashCell {
  let fees = 0n;
  let volume = 0n;
  let pnl = 0n;
  let gains = 0;
  let refund = 0n;
  for (const run of runs) {
    const w = run.byKind.wash;
    fees += w.fees;
    volume += w.volume;
    pnl += w.pnl;
    if (w.pnl > 0n) gains += 1;
    // The creator washes with its own accounts: of the pair's fees, those that count are the ones that went into repaying
    // its loss. Without them the pot is smaller by the pair's fees.
    refund += repaidMicro(run.loss, run.pot) - repaidMicro(run.loss, maxBig(0n, run.pot - w.fees));
  }
  const rate = volume === 0n ? 0 : Number(fees) / Number(volume);
  return {
    feeBps,
    markets: runs.length,
    feeBpsOfVolume: rate * 1e4,
    meanPnl: runs.length === 0 ? 0 : credits(pnl) / runs.length,
    gains,
    creatorRefund: fees === 0n ? 0 : Number(refund) / Number(fees),
    grantVolume: rate === 0 ? Infinity : 1000 / rate,
  };
}

/** The book at a price: its state after one order from the opening position. */
function bookAt(book: Book, price: number): BookState {
  const d = BigInt(Math.round(book.b * logit(price)));
  return quote(book, OPENING, d >= 0n ? 0 : 1, absBig(d)).state;
}

/**
 * What a small honest trader loses on a round trip: buys `spend` credits of YES at the price and sells the shares back at
 * once, in basis points of what the buy cost. Fee both ways, nothing else (the book returns the cash it took).
 */
export function roundTripBp(book: Book, price: number, spend: number, feeBps: number): number {
  const maker = new BookMaker(book);
  maker.state = bookAt(book, price);
  const shares = sharesForSpend(maker, 0, spend);
  const buy = maker.fill(0, shares);
  const buyFee = feeMicro(shares, buy, feeBps);
  const sell = maker.fill(0, -shares);
  const sellFee = feeMicro(-shares, sell, feeBps);
  return ((Number(buy + sell) + Number(buyFee + sellFee)) / Number(buy)) * 1e4;
}

/**
 * One cycle of the wash pair at a price: A buys YES, B buys the same number of NO, then A and B sell back, with the
 * fees, per 10,000 of the volume (basis points of volume). A complete set costs exactly 1 to open and returns 1.
 */
export function washCycleBp(book: Book, price: number, spend: number, feeBps: number): number {
  const maker = new BookMaker(book);
  maker.state = bookAt(book, price);
  const n = sharesForSpend(maker, 0, spend);
  let fees = 0n;
  let volume = 0n;
  const leg = (index: number, shares: bigint): void => {
    const c = maker.fill(index, shares);
    fees += feeMicro(shares, c, feeBps);
    volume += absBig(c);
  };
  leg(0, n);
  leg(1, n);
  leg(0, -n);
  leg(1, -n);
  return (Number(fees) / Number(volume)) * 1e4;
}

// ---------------------------------------------------------------------------
// scenario 4: orders and the cap
// ---------------------------------------------------------------------------

/** The levels an order of `spend` credits of YES takes from a price, for a spacing: the levels, and the price it ends at. */
export function sweepFromPrice(book: Book, price: number, spend: number): { levels: number; to: number } {
  const maker = new BookMaker(book);
  maker.state = bookAt(book, price);
  const bounds = boundaryPositions(book).map(Number);
  const from = Number(maker.d);
  const shares = minBig(sharesForSpend(maker, 0, spend), maker.room(0, 'buy'));
  const to = from + Number(shares);
  return { levels: levelsTouched(bounds, from, to), to: logistic(to / book.b) };
}

/** The share of fills that take a piece of more than `cap` levels. */
export function shareOver(levels: readonly number[], cap: number): number {
  return levels.length === 0 ? 0 : levels.filter((l) => l > cap).length / levels.length;
}

/** The number of levels each fill of the markets takes a piece of, for a book with these level boundaries. */
export function orderLevels(boundaries: readonly number[], runs: readonly MarketRun[]): number[] {
  const out: number[] = [];
  for (const run of runs) {
    let d = 0;
    for (const fill of run.fills) {
      const next = d + (fill.index === 0 ? Number(fill.shares) : -Number(fill.shares));
      out.push(levelsTouched(boundaries, d, next));
      d = next;
    }
  }
  return out;
}
