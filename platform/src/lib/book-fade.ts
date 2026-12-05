import { maxLossMicro, type Level } from '@/lib/book';
import {
  EMPTY_SHELF,
  budgetOf,
  filledCount,
  layerForReserve,
  layerReserve,
  lossNow,
  offersOf,
  putBack,
  residualLayers,
  worstLoss,
  type Layer,
  type Shelf,
  type Side,
} from '@/lib/book-layers';

/**
 * The reversible fade of the book (issue #219, `specs/market-maker.md` 7.1 and step 10). Pure functions: no storage,
 * no accounts, no engine. The collateral `K` buys a depth `b* = K / ln 2`; real resting orders count toward it and the
 * maker offers only the rest. This file decides, from the real depth near the price, which of the maker's unfilled
 * levels step aside and which come back, and keeps the budget of 7.1 whatever happens.
 *
 * ## The rule (7.1, Rule and Timing): gradual, the whole side
 *
 * One side of the book at a time (the asks, `up`, and the bids, `down`). The real depth of a side is the real size
 * within `depthTicks` of the reference price, as a `b` ({@link depthAsB}), in percent of the market's `b*`: at 100% the
 * real orders alone move the price as little as the maker does, and `b_maker = max(0, b* − b_real)` is nothing.
 * The maker steps back in {@link FADE_STEPS} quarters (owner, Dec 5): it quotes 100%, 75%, 50%, 25% or 0% of its
 * unfilled levels on that side ({@link FadeRule}):
 *
 * - **Out.** Step `k` (1 to 4) is reached when the side's real depth is at least `k/4` of `outPct` (31%, 62%, 94%, 125%
 *   of `b*` by default), the real book has depth on both sides of the price, and that depth has held for `holdMs` (a
 *   resting order can be cancelled, so only its persistence counts; each step waits out its own hold).
 * - **In.** The side drops from step `k` to `k − 1` as soon as its real depth falls below `k/4` of `inPct` (19%, 38%,
 *   56%, 75%). Between the two thresholds of a step nothing changes: that is the band that keeps it from flapping. The
 *   way back has no hold: a cancelled order must not leave the market without quotes for half a day.
 * - **Which levels.** At step `k` the maker pulls the unfilled levels whose lower whole percent falls on `k` of every 4
 *   ({@link stepRank}: every 4th level at step 1, every other at 2, three in 4 at 3, all at 4). So the quoted size near
 *   any price shrinks by a quarter a step, and the levels stay whole: no level is cut, the stored integers are never
 *   recomputed, and pulling or re-quoting one is exactly what it was when the rule went level by level. A filled or
 *   partly filled level is the maker's own inventory and is never pulled (3.4).
 * - **The whole side.** The levels pulled are all of the side's (`bandTicks` 99, the default), tails included. An admin
 *   can keep the tails by setting a band: only levels within `bandTicks` of the reference price are pulled then.
 * - **No refund.** Nothing leaves the maker when a level is pulled. The reserve behind it stays in the maker's account to the
 *   end of the market (the pool does not move), so a return at the old state needs no new money.
 *
 * ## Coming back (7.1, In)
 *
 * - **At the old state:** the level returns as it was, same size and price, in the unfilled part of its layer. If real
 *   orders moved the price while it was out, it is stale (an ask at or below the reference price, or below what the layer
 *   has filled; a bid at or above it) and arbitrageurs take it until the maker's price meets the book's. That costs
 *   `b·KL(p_book ‖ p_maker)` ({@link staleCostMicro}).
 * - **By re-anchoring:** a new layer, anchored at the reference price, with the reserve `R = K − worst loss` that nothing
 *   else is using; its worst loss is `R` and its depth `b'` ({@link layerForReserve}). It replaces every pulled level of
 *   the older layers, which are retired (else each later step back would re-anchor once more), and is itself pulled
 *   at once to the steps the sides are at.
 * - **Off by default** (`reanchor`, #219 review): the reference is a mid a 0.01-share order sets once a side's quotes
 *   are pulled, so every return is at the old state. What follows is the re-anchor as it works with `reanchor` on.
 * - **Which:** the old state when the stale cost is at most `staleCostMaxPct` of `R` (the value of the threshold is the
 *   open question 11 of the spec; the spec suggests 10%, the simulation of `scripts/book-fade-sim.ts` re-enters at the anchor, so 0%), else a re-anchor, if there is room for a layer
 *   (`maxLayers`) and it holds at least `minDepthPct` of `b`.
 * - **Consolidating:** otherwise (owner, Dec 5: the market maker must always come back) what all the layers hold is folded
 *   into frozen inventory ({@link residualLayers}: at most two layers that offer nothing, the cash rounded down in the
 *   maker's favour, a worst loss no more than before), every unfilled level retires, and one fresh layer is anchored at
 *   the price with all of `K` that leaves. Only when nothing of `K` is left do the stale levels come back at the old
 *   state, as far as `K` allows.
 *
 * ## The budget (7.1, Budget)
 *
 * At all times the worst loss of everything the maker holds plus the posted levels is at most `K`
 * ({@link worstLoss}). A fade only lowers it; a return at the old state is made only if it stays within `K`; a re-anchor
 * is sized from what is left. So the bound holds by construction, over every sequence (`tests/unit/book-fade.test.ts`).
 */

export type FadeMode = 'off' | 'auto';

/** How many steps the maker steps back in: a quarter of its quotes each (owner, Dec 5). */
export const FADE_STEPS = 4;

/** The parameters of the rule. Whole numbers, as the settings keep them. */
export interface FadeRule {
  /**
   * Which levels may be pulled: those within this many whole percent of the reference price. 99, the default, is the
   * whole side; less keeps the tails quoted (an admin's option).
   */
  readonly bandTicks: number;
  /** A side is pulled whole when its real depth is at least this percent of `b*`; step `k` at `k/4` of it. */
  readonly outPct: number;
  /** A side at step `k` drops a step when its real depth is below `k/4` of this percent of `b*`. Below `outPct`. */
  readonly inPct: number;
  /** The real depth must have been there this long before a side steps back, in milliseconds. */
  readonly holdMs: number;
  /** How far from the reference price the real depth counts, in whole percent. */
  readonly depthTicks: number;
  /** A stale return at the old state is taken when its cost is at most this percent of the free reserve `R`. */
  readonly staleCostMaxPct: number;
  /** A re-anchored layer must hold at least this percent of the market's `b`. */
  readonly minDepthPct: number;
  /** How many layers the maker may have. */
  readonly maxLayers: number;
  /**
   * Whether stale levels may come back as a fresh layer anchored at the reference price. Off (the default): they come
   * back at the old state, and the maker's price moves only by trades against its own curve. The reference is the mid of
   * the whole book, which one 0.01-share order far from the price sets once the maker's quotes on that side are pulled:
   * a layer anchored there sold NO at 27% in a market at 50% (#219 review, `tests/integration/book-fade-anchor.test.ts`).
   * On only in the tests of the re-anchor itself, until it has an anchor nobody can set for nothing.
   */
  readonly reanchor: boolean;
}

/** 99 for `bandTicks`: every level of a side (the reference price is at least 1%, every level at most 99%). */
export const WHOLE_SIDE_TICKS = 99;

export const FADE_RULE_DEFAULTS: FadeRule = {
  bandTicks: WHOLE_SIDE_TICKS,
  outPct: 125,
  inPct: 75,
  holdMs: 43_200_000,
  depthTicks: 10,
  staleCostMaxPct: 0,
  minDepthPct: 5,
  maxLayers: 4,
  reanchor: false,
};

/**
 * The fewest layers the rule may allow: a consolidation can leave two frozen layers and needs one fresh layer to re-quote
 * (#219). A smaller `maxLayers` is refused by {@link validRule} and raised to this by {@link effectiveRule}.
 */
export const MIN_MAX_LAYERS = 3;

/** The part of the rule an admin sets (the settings and the per-market override); the rest are constants of the rule. */
export const FADE_RULE_LIMITS = {
  bandTicks: { min: 1, max: WHOLE_SIDE_TICKS },
  outPct: { min: 50, max: 300 },
  inPct: { min: 5, max: 200 },
  holdMs: { min: 0, max: 86_400_000 },
} as const;

export type FadeRuleKey = keyof typeof FADE_RULE_LIMITS;

/** Whether `rule` is a valid setting: in range, and `inPct` strictly below `outPct` (the hysteresis). */
export function validRule(rule: Pick<FadeRule, FadeRuleKey> & { maxLayers?: number }): boolean {
  if (rule.maxLayers !== undefined && !(Number.isInteger(rule.maxLayers) && rule.maxLayers >= MIN_MAX_LAYERS)) {
    return false;
  }
  return (
    (Object.keys(FADE_RULE_LIMITS) as FadeRuleKey[]).every((key) => {
      const value = rule[key];
      return Number.isInteger(value) && value >= FADE_RULE_LIMITS[key].min && value <= FADE_RULE_LIMITS[key].max;
    }) && rule.inPct < rule.outPct
  );
}

/** The state the fade keeps for a market: its layers and what is pending. Stored with the levels (`lib/book-fade-params.ts`). */
export interface FadeState {
  readonly layers: readonly Layer[];
  /** Steps that are waiting out the hold: `side:k` ({@link stepKey}) and when the depth for it was first seen (ms). */
  readonly rested: Readonly<Record<string, number>>;
  /** The step each side is at, 0 (every level quoted) to {@link FADE_STEPS} (all pulled); absent is 0 and 0. */
  readonly steps?: SideSteps;
  /** How many events there have been (the next one is `seq + 1`); the audit rows are numbered by it. */
  readonly seq: number;
  /** When the last event happened, in milliseconds since the epoch; absent before the first. */
  readonly at?: number | null;
  /** An admin's override for this market, `null` for the setting. */
  readonly mode: FadeMode | null;
  /** An admin's override of the rule for this market. */
  readonly rule: Partial<Pick<FadeRule, FadeRuleKey>> | null;
}

/** Real resting depth by YES price in whole percent: micro-shares of bids and of asks, no account on it. */
export interface RealDepth {
  readonly bid: ReadonlyMap<number, bigint>;
  readonly ask: ReadonlyMap<number, bigint>;
}

export const NO_DEPTH: RealDepth = { bid: new Map(), ask: new Map() };

/** How far each side has stepped back: 0 to {@link FADE_STEPS}. `up` is the asks, `down` the bids. */
export interface SideSteps {
  readonly up: number;
  readonly down: number;
}

export const NO_STEPS: SideSteps = { up: 0, down: 0 };

/** The key a step's hold is kept under in `rested`. */
export const stepKey = (side: Side, step: number): string => `${side}:${step}`;

/**
 * Which step pulls a level, by its lower whole percent: the level is pulled from that step on. 0, 2, 1, 3 for the
 * percents 0, 1, 2, 3 (mod 4), so that step 2 pulls every other level and steps 1 and 3 spread evenly too.
 */
const STEP_ORDER = [0, 2, 1, 3] as const;
export const stepRank = (loTicks: number): number => STEP_ORDER[((loTicks % FADE_STEPS) + FADE_STEPS) % FADE_STEPS];

// ---------------------------------------------------------------------------
// prices and ticks
// ---------------------------------------------------------------------------

const clampTicks = (ticks: number): number => Math.min(99, Math.max(1, Math.round(ticks)));

/**
 * The whole percents a level sits between: its YES price `a` is strictly between `lo/100` and `hi/100`. A real order
 * within one tick of the level is at `lo` or `hi`.
 */
export function levelTicks(level: Level, side: Side): { lo: number; hi: number } {
  const num = side === 'up' ? level.cost : level.size - level.cost;
  return { lo: Number((100n * num) / level.size), hi: Number((100n * num + level.size - 1n) / level.size) };
}

/** The YES price of a level, as a fraction of 1, for display. */
export function levelYesPrice(level: Level, side: Side): number {
  const num = side === 'up' ? level.cost : level.size - level.cost;
  return Number(num) / Number(level.size);
}

/** A level's key: unique within a layer's side, as sizes and costs are, and stable while it fades and returns. */
export const levelKey = (layerId: number, side: Side, level: Level): string =>
  `${layerId}:${side}:${level.size}:${level.cost}`;

/** The curve price of a layer at its position: `σ(logit(anchor) + d / b)`. */
export function layerCurvePrice(layer: Layer): number {
  const x = Math.log(layer.anchorTicks / (100 - layer.anchorTicks)) + Number(layer.d) / layer.b;
  return 1 / (1 + Math.exp(-x));
}

/**
 * What a stale return costs the maker, `b·KL(p_book ‖ p_maker)` in micro-units (7.1): the most an arbitrageur who knows
 * the book's price gains by moving the maker's price to it. Book at 60 / 70 / 80 / 90% against a maker at 50%: 2.9 / 11.9
 * / 27.8 / 53.1 for `K = 100`. A float for a decision and a display, never for money.
 */
export function staleCostMicro(b: number, pBook: number, pMaker: number): number {
  const kl = (p: number, q: number): number => (p <= 0 ? 0 : p * Math.log(p / q));
  return b * (kl(pBook, pMaker) + kl(1 - pBook, 1 - pMaker));
}

/** The depth, as the `b` that moves the price as much per share (`p(1−p)/b`), of `sizeMicro` shares over `widthTicks` of price. */
export function depthAsB(sizeMicro: bigint, refTicks: number, widthTicks: number): number {
  const p = refTicks / 100;
  return (Number(sizeMicro) * p * (1 - p)) / (widthTicks / 100);
}

function sumTicks(depth: ReadonlyMap<number, bigint>, from: number, to: number): bigint {
  let sum = 0n;
  for (const [tick, size] of depth) if (tick >= from && tick <= to) sum += size;
  return sum;
}

// ---------------------------------------------------------------------------
// the reference price and the numbers behind the rule
// ---------------------------------------------------------------------------

export interface RuleInput {
  /** The market's `b`; `K` is its `maxLossMicro`. */
  readonly b: number;
  readonly layers: readonly Layer[];
  readonly real: RealDepth;
  /** The last trade's YES price in whole percent, for a reference price when the book has no two sides. */
  readonly lastTicks?: number | null;
}

/**
 * The reference price in whole percent: the mid of the best bid and the best ask of the whole book, the maker's offers
 * and the real orders, so that real orders inside the maker's spread count, and a gap the maker left (a faded stretch) is
 * the real book's. With one side missing, the last trade; with none, the curve price of the newest layer.
 */
export function referenceTicks(input: RuleInput): number | null {
  let bid: number | null = null;
  let ask: number | null = null;
  for (const tick of input.real.bid.keys()) if (bid === null || tick > bid) bid = tick;
  for (const tick of input.real.ask.keys()) if (ask === null || tick < ask) ask = tick;
  const makerAsk = offersOf(input.layers, 'up')[0];
  const makerBid = offersOf(input.layers, 'down')[0];
  const priceOf = (o: { priceNum: bigint; priceDen: bigint }): number =>
    (100 * Number(o.priceNum)) / Number(o.priceDen);
  if (makerAsk && (ask === null || priceOf(makerAsk) < ask)) ask = priceOf(makerAsk);
  if (makerBid && (bid === null || priceOf(makerBid) > bid)) bid = priceOf(makerBid);
  if (bid !== null && ask !== null) return clampTicks((bid + ask) / 2);
  if (input.lastTicks != null) return clampTicks(input.lastTicks);
  const newest = input.layers[input.layers.length - 1];
  return newest ? clampTicks(100 * layerCurvePrice(newest)) : null;
}

/** The numbers 7.1 shows: where the band is, how deep the real book is as a `b`, and what the maker still supplies. */
export interface FadeNumbers {
  readonly referenceTicks: number | null;
  readonly bandLowTicks: number | null;
  readonly bandHighTicks: number | null;
  /** The real bid depth below the reference price and ask depth above it, within `depthTicks`, as a `b` (micro-units). */
  readonly realBidB: number;
  readonly realAskB: number;
  /** The smaller of the two: `b_real`. */
  readonly realB: number;
  /** `b_maker = max(0, b* − b_real)`. */
  readonly makerB: number;
  readonly bStar: number;
  /** The worst loss of everything held and posted, the carried loss, and the collateral they must stay within. */
  readonly reserveMicro: bigint;
  readonly exposureMicro: bigint;
  readonly postedMicro: bigint;
  readonly budgetMicro: bigint;
  readonly headroomMicro: bigint;
}

export function fadeNumbers(input: RuleInput, rule: FadeRule): FadeNumbers {
  const ref = referenceTicks(input);
  const budget = budgetOf(input.b);
  const reserve = worstLoss(input.layers);
  const exposure = lossNow(input.layers);
  let realBidB = 0;
  let realAskB = 0;
  if (ref !== null) {
    realBidB = depthAsB(sumTicks(input.real.bid, ref - rule.depthTicks, ref), ref, rule.depthTicks);
    realAskB = depthAsB(sumTicks(input.real.ask, ref, ref + rule.depthTicks), ref, rule.depthTicks);
  }
  const realB = Math.min(realBidB, realAskB);
  return {
    referenceTicks: ref,
    // Where levels may be pulled: the whole book (1% to 99%) by default.
    bandLowTicks: ref === null ? null : Math.max(1, ref - rule.bandTicks),
    bandHighTicks: ref === null ? null : Math.min(99, ref + rule.bandTicks),
    realBidB,
    realAskB,
    realB,
    makerB: Math.max(0, input.b - realB),
    bStar: input.b,
    reserveMicro: reserve,
    exposureMicro: exposure,
    postedMicro: reserve > exposure ? reserve - exposure : 0n,
    budgetMicro: budget,
    headroomMicro: budget > reserve ? budget - reserve : 0n,
  };
}

// ---------------------------------------------------------------------------
// the step
// ---------------------------------------------------------------------------

export type FadeEventKind = 'out' | 'in' | 'reanchor' | 'retire' | 'restore';

/** A level the step moved, for the audit rows: where it was and what it was, no account on it. */
export interface FadedLevel {
  readonly layer: number;
  readonly side: Side;
  readonly sizeMicro: bigint;
  readonly costMicro: bigint;
  readonly lo: number;
  readonly hi: number;
}

export interface FadeEvent {
  readonly kind: FadeEventKind;
  /** The levels that faded, returned, or were retired; empty for a re-anchor. */
  readonly levels: readonly FadedLevel[];
  /** For a re-anchor: the layer's id, its anchor, its depth `b'` and the reserve it was given. */
  readonly layer?: {
    readonly id: number;
    readonly anchorTicks: number;
    readonly b: number;
    readonly reserveMicro: bigint;
  };
  /** The cost of the stale return that was weighed, in micro-units, when one was. */
  readonly staleCostMicro?: number;
  readonly referenceTicks: number | null;
  /** The worst loss of everything before and after (7.1 Budget): a fade lowers it, a return raises it by what it re-posts. */
  readonly reserveBeforeMicro: bigint;
  readonly reserveAfterMicro: bigint;
}

export interface FadeStep {
  readonly layers: Layer[];
  readonly rested: Record<string, number>;
  /** The step each side is at after this one. */
  readonly steps: SideSteps;
  readonly events: FadeEvent[];
  readonly numbers: FadeNumbers;
}

const ref = (layer: Layer, side: Side, level: Level): FadedLevel => {
  const { lo, hi } = levelTicks(level, side);
  return { layer: layer.id, side, sizeMicro: level.size, costMicro: level.cost, lo, hi };
};

const without = <T>(items: readonly T[], at: number): T[] => items.filter((_, i) => i !== at);

/**
 * Whether a pulled level is priced below the last level its layer has filled (in part or whole) on its side. Put back,
 * it would sit behind that dearer level in the layer's position order, so the layer's offers would not be best first: a
 * crossed book, and a taker paying the dear level first (#219 money review). Such a level never comes back; it retires.
 */
function belowFilled(layer: Layer, side: Side, level: Level): boolean {
  const levels = side === 'up' ? layer.up : layer.down;
  const filled = filledCount(levels, side === 'up' ? layer.d : -layer.d);
  if (filled === 0) return false;
  const last = levels[filled - 1];
  return level.cost * last.size < last.cost * level.size;
}

/** Whether a faded level is stale now: it would be sold below the reference price, or below what its layer has filled. */
function isStale(layer: Layer, side: Side, level: Level, refTicks: number): boolean {
  const { lo, hi } = levelTicks(level, side);
  const outside = side === 'up' ? hi <= refTicks : lo >= refTicks;
  return outside || belowFilled(layer, side, level);
}

/** Puts a level back into its layer, in the unfilled part. Returns false (and changes nothing) if the budget would break. */
function putBackLevel(layers: Layer[], i: number, side: Side, level: Level, budget: bigint): boolean {
  const layer = layers[i];
  const levels = side === 'up' ? layer.up : layer.down;
  const placed = putBack(levels, side === 'up' ? layer.d : -layer.d, level);
  const next: Layer = { ...layer, [side]: placed };
  const trial = layers.map((l, j) => (j === i ? next : l));
  if (worstLoss(trial) > budget) return false;
  layers[i] = next;
  return true;
}

/** The shelf of a layer without the level at `at` on `side`. */
function shelfWithout(shelf: Shelf, side: Side, at: number): Shelf {
  return side === 'up'
    ? { up: without(shelf.up, at), down: shelf.down }
    : { up: shelf.up, down: without(shelf.down, at) };
}

/** What the rule is for a market: the defaults, then the setting, then the market's own. */
export function effectiveRule(...layersOfRule: (Partial<FadeRule> | null | undefined)[]): FadeRule {
  // Only numbers come from a setting or a stored rule: `reanchor` stays the default's (off) whatever they say.
  const merged: Record<string, number | boolean> = { ...FADE_RULE_DEFAULTS };
  for (const part of layersOfRule) {
    if (!part) continue;
    for (const [key, value] of Object.entries(part)) if (typeof value === 'number') merged[key] = value;
  }
  // Whatever a stored rule or a caller says, the market maker can always re-quote (#219).
  if (!((merged.maxLayers as number) >= MIN_MAX_LAYERS)) merged.maxLayers = MIN_MAX_LAYERS;
  return merged as unknown as FadeRule;
}

export interface StepInput extends RuleInput {
  readonly rule: FadeRule;
  /** `'off'` is the kill switch: nothing fades and everything that has faded comes back. */
  readonly mode: FadeMode;
  /** The time of the event, in milliseconds. */
  readonly now: number;
  readonly rested: Readonly<Record<string, number>>;
  /** The step each side is at now; absent is 0 and 0 (a market that never faded, or faded under the old rule). */
  readonly steps?: SideSteps;
}

/** A side's real depth in percent of the market's `b*`: what the thresholds of the rule are written in. */
export function depthPct(numbers: Pick<FadeNumbers, 'realAskB' | 'realBidB' | 'bStar'>, side: Side): number {
  const real = side === 'up' ? numbers.realAskB : numbers.realBidB;
  return numbers.bStar > 0 ? (100 * real) / numbers.bStar : 0;
}

/**
 * The step a side moves to (7.1, gradual): down a step at once each time the depth is below the step's share of
 * `inPct`, up to the highest step whose share of `outPct` the depth reaches, a step at a time as each has rested for
 * `holdMs`. Writes the holds still running into `restedOut`. Pure; a float only for this decision, never for money.
 */
export function nextStep(
  side: Side,
  current: number,
  pct: number,
  rule: FadeRule,
  canPull: boolean,
  now: number,
  restedIn: Readonly<Record<string, number>>,
  restedOut: Record<string, number>,
): number {
  let step = Math.max(0, Math.min(FADE_STEPS, Math.trunc(current)));
  while (step > 0 && pct * FADE_STEPS < rule.inPct * step) step -= 1;
  if (!canPull) return step;
  let reach = step;
  while (reach < FADE_STEPS && pct * FADE_STEPS >= rule.outPct * (reach + 1)) reach += 1;
  let held = true;
  for (let k = step + 1; k <= reach; k += 1) {
    const key = stepKey(side, k);
    const since = restedIn[key] ?? now;
    if (held && now - since >= rule.holdMs) {
      step = k;
      continue;
    }
    held = false;
    restedOut[key] = since;
  }
  return step;
}

/**
 * Whether a side at `step` pulls a level: it is within the band around the reference price and its lower whole
 * percent is one of the `step` in 4 that step pulls ({@link stepRank}). Filled levels are the caller's to leave alone.
 */
export function pulledAt(level: Level, side: Side, step: number, referenceTicks: number, rule: FadeRule): boolean {
  if (step <= 0) return false;
  const { lo, hi } = levelTicks(level, side);
  if (!(hi > referenceTicks - rule.bandTicks && lo < referenceTicks + rule.bandTicks)) return false;
  return stepRank(lo) < step;
}

/**
 * One step of the rule: what is pulled, what is re-quoted and what is re-anchored, from the real depth now. Called after
 * every order and cancel of a market (`server/book-fade.ts`); it does a bounded amount of work (the levels of at most
 * `maxLayers` layers) and touches no storage. The layers it returns are the new state; `events` are what to audit.
 */
export function stepFade(input: StepInput): FadeStep {
  const { rule, now, b } = input;
  const layers = input.layers.map((layer) => ({ ...layer }));
  const events: FadeEvent[] = [];
  const budget = budgetOf(b);
  const numbers = fadeNumbers({ ...input, layers }, rule);
  const reference = numbers.referenceTicks;
  const rested: Record<string, number> = {};
  const reserve = () => worstLoss(layers);
  const auto = input.mode === 'auto' && reference !== null;

  // -- the steps --------------------------------------------------------------
  // A side steps back only while the real book has depth on both sides of the price (else the reference price is the
  // last trade's or the maker's own, and real orders on one side are no market yet); it comes back on its own depth.
  const prior = input.steps ?? NO_STEPS;
  let steps: SideSteps = NO_STEPS;
  if (auto) {
    const bothSides =
      sumTicks(input.real.bid, reference - rule.depthTicks, reference) > 0n &&
      sumTicks(input.real.ask, reference, reference + rule.depthTicks) > 0n;
    const at = (side: Side) =>
      nextStep(side, prior[side], depthPct(numbers, side), rule, bothSides, now, input.rested, rested);
    steps = { up: at('up'), down: at('down') };
  }
  const wanted = (level: Level, side: Side): boolean => auto && pulledAt(level, side, steps[side], reference, rule);

  // -- coming back ----------------------------------------------------------
  // The pulled levels the steps no longer pull (all of them, when the fade is off), nearest to the price first.
  interface Candidate {
    layer: number;
    side: Side;
    level: Level;
    stale: boolean;
  }
  const centre = reference ?? 50;
  const candidates: (Candidate & { distance: number })[] = [];
  layers.forEach((layer, i) => {
    for (const side of ['up', 'down'] as const) {
      for (const level of layer.shelf[side]) {
        if (wanted(level, side)) continue;
        const { lo, hi } = levelTicks(level, side);
        const stale = input.mode !== 'off' && reference !== null && isStale(layer, side, level, reference);
        candidates.push({ layer: i, side, level, stale, distance: Math.abs((lo + hi) / 2 - centre) });
      }
    }
  });
  candidates.sort((x, y) => x.distance - y.distance);

  const outOfOrder: FadedLevel[] = [];
  const bringBack = (list: Candidate[]): FadedLevel[] => {
    const back: FadedLevel[] = [];
    for (const c of list) {
      const before = layers[c.layer];
      const at = before.shelf[c.side].indexOf(c.level);
      if (at < 0) continue;
      if (belowFilled(before, c.side, c.level)) {
        // Off the shelf for good (the kill switch too): its reserve was never counted while it was pulled.
        layers[c.layer] = { ...before, shelf: shelfWithout(before.shelf, c.side, at) };
        outOfOrder.push(ref(before, c.side, c.level));
        continue;
      }
      if (!putBackLevel(layers, c.layer, c.side, c.level, budget)) continue;
      layers[c.layer] = { ...layers[c.layer], shelf: shelfWithout(before.shelf, c.side, at) };
      back.push(ref(before, c.side, c.level));
    }
    return back;
  };

  // The ones that are stale (an ask at or below the price, a bid at or above it, anything below what its layer has filled)
  // would be sold at a loss until the maker's price meets the book's: the old state costs b·KL. If that is more than
  // `staleCostMaxPct` of the reserve nothing else is using, a new layer at the price of the day takes their place instead.
  // Stale needs no trade: the reference is the mid of the whole book, so cancelling one side of the real depth moves it off
  // the layer's price and the pulled levels near it are then on the wrong side. The cost is b·KL(book ‖ maker), above 0.
  const stale = candidates.filter((c) => c.stale);
  let anchor: Layer | null = null;
  /** A consolidation: the layers that replace all of today's (the frozen inventory), when there is one. */
  let folded: Layer[] | null = null;
  let staleCost: number | undefined;
  let returnStale = true;
  if (stale.length > 0 && reference !== null) {
    const free = budget > reserve() ? budget - reserve() : 0n;
    const involved = [...new Set(stale.map((c) => c.layer))];
    staleCost = involved.reduce(
      (sum, i) => sum + staleCostMicro(layers[i].b, reference / 100, layerCurvePrice(layers[i])),
      0,
    );
    if (rule.reanchor && staleCost > (Number(free) * rule.staleCostMaxPct) / 100) {
      returnStale = false;
      const next = layers.reduce((id, layer) => Math.max(id, layer.id + 1), 0);
      if (layers.length < rule.maxLayers) {
        const fresh = layerForReserve(next, free, clampTicks(reference));
        if (fresh && fresh.b >= (b * rule.minDepthPct) / 100) anchor = fresh;
      }
      if (!anchor) {
        // No room for a layer, or one too thin: consolidate (owner, Dec 5: the market maker must always come back). What
        // every layer holds is folded into frozen inventory (`residualLayers`, at most two layers, worst loss no more than
        // before), every unfilled level retires, and one fresh layer is anchored at the price with all the reserve that
        // leaves, however thin. So the layers never run out and the market maker re-quotes after any number of re-anchors.
        const residual = residualLayers(layers, next);
        const left = budget - worstLoss(residual);
        const fresh = left > 0n ? layerForReserve(next + 1, left, clampTicks(reference)) : null;
        if (fresh) {
          folded = residual;
          anchor = fresh;
        } else {
          // Nothing is left of K to quote with: the stale levels come back at the old state as far as K allows.
          returnStale = true;
        }
      }
    }
  }
  const eventBase = { referenceTicks: reference, reserveBeforeMicro: worstLoss(input.layers) };
  if (anchor && folded) {
    const retired: FadedLevel[] = [];
    for (const layer of layers) {
      if (layer.frozen) continue;
      for (const side of ['up', 'down'] as const)
        for (const level of [...layer[side], ...layer.shelf[side]]) retired.push(ref(layer, side, level));
    }
    layers.splice(0, layers.length, ...folded, anchor);
    events.push({
      kind: 'reanchor',
      levels: [],
      layer: { id: anchor.id, anchorTicks: anchor.anchorTicks, b: anchor.b, reserveMicro: layerReserve(anchor) },
      staleCostMicro: staleCost,
      ...eventBase,
      reserveAfterMicro: reserve(),
    });
    events.push({ kind: 'retire', levels: retired, ...eventBase, reserveAfterMicro: reserve() });
  } else if (anchor) {
    // The new layer replaces every pulled level of the older layers, the ones the steps still pull too: they leave the
    // shelves, and the reserve they stood for (never counted in the worst loss while they were pulled) is the new layer's.
    // Retiring only the ones coming back now would leave the rest to re-anchor again at each later step back.
    const retired: FadedLevel[] = [];
    layers.forEach((layer, i) => {
      for (const side of ['up', 'down'] as const)
        for (const level of layer.shelf[side]) retired.push(ref(layer, side, level));
      layers[i] = { ...layer, shelf: EMPTY_SHELF };
    });
    layers.push(anchor);
    events.push({
      kind: 'reanchor',
      levels: [],
      layer: { id: anchor.id, anchorTicks: anchor.anchorTicks, b: anchor.b, reserveMicro: layerReserve(anchor) },
      staleCostMicro: staleCost,
      ...eventBase,
      reserveAfterMicro: reserve(),
    });
    events.push({ kind: 'retire', levels: retired, ...eventBase, reserveAfterMicro: reserve() });
  } else {
    const back = bringBack(returnStale ? candidates : candidates.filter((c) => !c.stale));
    if (back.length > 0) {
      events.push({
        kind: input.mode === 'off' ? 'restore' : 'in',
        levels: back,
        staleCostMicro: returnStale ? staleCost : undefined,
        ...eventBase,
        reserveAfterMicro: reserve(),
      });
    }
    if (outOfOrder.length > 0) {
      events.push({ kind: 'retire', levels: outOfOrder, ...eventBase, reserveAfterMicro: reserve() });
    }
  }

  // -- pulling ----------------------------------------------------------------
  // The unfilled levels the steps pull, on every layer (a layer added just now too). The filled prefix of a side never
  // moves, so the position and the cash of every layer stay as they were: a pull moves no money.
  if (auto && (steps.up > 0 || steps.down > 0)) {
    const gone: FadedLevel[] = [];
    const before = reserve();
    layers.forEach((layer, i) => {
      let next = layer;
      for (const side of ['up', 'down'] as const) {
        if (steps[side] === 0) continue;
        const levels = next[side];
        const filled = filledCount(levels, side === 'up' ? next.d : -next.d);
        const keep = levels.slice(0, filled);
        const pull: Level[] = [];
        for (const level of levels.slice(filled)) (wanted(level, side) ? pull : keep).push(level);
        if (pull.length === 0) continue;
        next = {
          ...next,
          [side]: keep,
          shelf: { ...next.shelf, [side]: [...next.shelf[side], ...pull] },
        };
        for (const level of pull) gone.push(ref(layer, side, level));
      }
      layers[i] = next;
    });
    if (gone.length > 0) {
      events.push({
        kind: 'out',
        levels: gone,
        referenceTicks: reference,
        reserveBeforeMicro: before,
        reserveAfterMicro: reserve(),
      });
    }
  }

  return { layers, rested, steps, events, numbers: fadeNumbers({ ...input, layers }, rule) };
}

/** The most the maker can lose is `K`, whatever happened: the invariant 7.1 states, for a test or a check. */
export function withinBudget(b: number, layers: readonly Layer[]): boolean {
  return worstLoss(layers) <= maxLossMicro(b);
}

/** Everything a layer still offers or has faded, for display: the position of each level, no account. */
export interface PublicLevel {
  readonly layer: number;
  readonly side: Side;
  /** YES price in percent, the middle of the level. */
  readonly priceTicks: number;
  readonly sizeMicro: bigint;
  readonly status: 'open' | 'partial' | 'filled' | 'faded';
}

export function publicLevels(layers: readonly Layer[]): PublicLevel[] {
  const out: PublicLevel[] = [];
  for (const layer of layers) {
    for (const side of ['up', 'down'] as const) {
      const levels = side === 'up' ? layer.up : layer.down;
      let start = 0n;
      const offset = side === 'up' ? layer.d : -layer.d;
      for (const level of levels) {
        const status = offset >= start + level.size ? 'filled' : offset > start ? 'partial' : 'open';
        out.push({
          layer: layer.id,
          side,
          priceTicks: 100 * levelYesPrice(level, side),
          sizeMicro: level.size,
          status,
        });
        start += level.size;
      }
      for (const level of layer.shelf[side]) {
        out.push({
          layer: layer.id,
          side,
          priceTicks: 100 * levelYesPrice(level, side),
          sizeMicro: level.size,
          status: 'faded',
        });
      }
    }
  }
  return out;
}
