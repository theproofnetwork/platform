import { maxLossMicro, type Level } from '@/lib/book';
import {
  budgetOf,
  filledCount,
  layerForReserve,
  layerReserve,
  lossNow,
  offersOf,
  putBack,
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
 * ## The rule (7.1, Rule and Timing)
 *
 * The depth a level is worth is its size: a level of 1% holds `b·0.01 / (p(1−p))` shares, so real size within one tick
 * of it that is at least the level's own is a real depth of at least `b` there, and the maker's share
 * `b_maker = max(0, b* − b_real)` is nothing. That is the rule, one level at a time ({@link FadeRule}):
 *
 * - **Out.** A level fades when it is unfilled (a filled level is a bid and stays, 3.4), near the price (within
 *   `bandTicks` of the reference price), not in a tail (the asks from 90% up and the bids to 10% stay as the backstop),
 *   the real depth on its side within one tick of it is at least `outPct` of its size, the real book has depth on both sides of
 *   the price, and all that has held for `holdMs` (a resting order can be cancelled, so only its persistence counts).
 * - **In.** A faded level comes back as soon as the real depth near it falls below `inPct` of its size. Between the two
 *   thresholds nothing changes: that is the band that keeps it from flapping.
 * - **No refund.** Nothing leaves the maker when a level fades. The reserve behind it stays in the maker's account to the
 *   end of the market (the pool does not move), so a return at the old state needs no new money.
 *
 * ## Coming back (7.1, In)
 *
 * - **At the old state:** the level returns as it was, same size and price, in the unfilled part of its layer. If real
 *   orders moved the price while it was out, it is stale (an ask at or below the reference price, or below what the layer
 *   has filled; a bid at or above it) and arbitrageurs take it until the maker's price meets the book's. That costs
 *   `b·KL(p_book ‖ p_maker)` ({@link staleCostMicro}).
 * - **By re-anchoring:** a new layer, anchored at the reference price, with the reserve `R = K − worst loss` that nothing
 *   else is using; its worst loss is `R` and its depth `b'` ({@link layerForReserve}). The stale levels it replaces are retired.
 * - **Which:** the old state when the stale cost is at most `staleCostMaxPct` of `R` (the value of the threshold is the
 *   open question 11 of the spec; the spec suggests 10%, the simulation of `scripts/book-fade-sim.ts` re-enters at the anchor, so 0%), else a re-anchor, if there is room for a layer
 *   (`maxLayers`) and it holds at least `minDepthPct` of `b`; otherwise the stale levels stay out.
 *
 * ## The budget (7.1, Budget)
 *
 * At all times the worst loss of everything the maker holds plus the posted levels is at most `K`
 * ({@link worstLoss}). A fade only lowers it; a return at the old state is made only if it stays within `K`; a re-anchor
 * is sized from what is left. So the bound holds by construction, over every sequence (`tests/unit/book-fade.test.ts`).
 */

export type FadeMode = 'off' | 'auto';

/** The parameters of the rule. Whole numbers, as the settings keep them. */
export interface FadeRule {
  /** The half-width of the band around the reference price, in whole percent. */
  readonly bandTicks: number;
  /** A level fades out when the real depth near it is at least this percent of its size. */
  readonly outPct: number;
  /** A faded level returns when the real depth near it is below this percent of its size. Below `outPct`. */
  readonly inPct: number;
  /** The real depth must have been there this long before a level fades, in milliseconds. */
  readonly holdMs: number;
  /** A stale return at the old state is taken when its cost is at most this percent of the free reserve `R`. */
  readonly staleCostMaxPct: number;
  /** A re-anchored layer must hold at least this percent of the market's `b`. */
  readonly minDepthPct: number;
  /** How many layers the maker may have. */
  readonly maxLayers: number;
  /** The asks from `tailHighTicks` up and the bids down to `tailLowTicks` never fade, in whole percent. */
  readonly tailLowTicks: number;
  readonly tailHighTicks: number;
}

export const FADE_RULE_DEFAULTS: FadeRule = {
  bandTicks: 10,
  outPct: 125,
  inPct: 75,
  holdMs: 43_200_000,
  staleCostMaxPct: 0,
  minDepthPct: 5,
  maxLayers: 4,
  tailLowTicks: 10,
  tailHighTicks: 90,
};

/** The part of the rule an admin sets (the settings and the per-market override); the rest are constants of the rule. */
export const FADE_RULE_LIMITS = {
  bandTicks: { min: 1, max: 25 },
  outPct: { min: 50, max: 300 },
  inPct: { min: 5, max: 200 },
  holdMs: { min: 0, max: 86_400_000 },
} as const;

export type FadeRuleKey = keyof typeof FADE_RULE_LIMITS;

/** Whether `rule` is a valid setting: in range, and `inPct` strictly below `outPct` (the hysteresis). */
export function validRule(rule: Pick<FadeRule, FadeRuleKey>): boolean {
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
  /** Fades that are waiting out the hold: the level's key and when real depth was first seen there (ms). */
  readonly rested: Readonly<Record<string, number>>;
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

function supportOf(real: RealDepth, level: Level, side: Side): bigint {
  const { lo, hi } = levelTicks(level, side);
  const depth = side === 'up' ? real.ask : real.bid;
  return (depth.get(lo) ?? 0n) + (hi !== lo ? (depth.get(hi) ?? 0n) : 0n);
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
  /** The real bid depth below the reference price and ask depth above it, within the band, as a `b` (micro-units). */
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
    realBidB = depthAsB(sumTicks(input.real.bid, ref - rule.bandTicks, ref), ref, rule.bandTicks);
    realAskB = depthAsB(sumTicks(input.real.ask, ref, ref + rule.bandTicks), ref, rule.bandTicks);
  }
  const realB = Math.min(realBidB, realAskB);
  return {
    referenceTicks: ref,
    bandLowTicks: ref === null ? null : ref - rule.bandTicks,
    bandHighTicks: ref === null ? null : ref + rule.bandTicks,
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
  readonly events: FadeEvent[];
  readonly numbers: FadeNumbers;
}

const ref = (layer: Layer, side: Side, level: Level): FadedLevel => {
  const { lo, hi } = levelTicks(level, side);
  return { layer: layer.id, side, sizeMicro: level.size, costMicro: level.cost, lo, hi };
};

const without = <T>(items: readonly T[], at: number): T[] => items.filter((_, i) => i !== at);

/** Whether a faded level is stale now: it would be sold below the reference price, or below what its layer has filled. */
function isStale(layer: Layer, side: Side, level: Level, refTicks: number): boolean {
  const { lo, hi } = levelTicks(level, side);
  const outside = side === 'up' ? hi <= refTicks : lo >= refTicks;
  if (outside) return true;
  const levels = side === 'up' ? layer.up : layer.down;
  const filled = filledCount(levels, side === 'up' ? layer.d : -layer.d);
  if (filled === 0) return false;
  const last = levels[filled - 1];
  return level.cost * last.size < last.cost * level.size;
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
  const merged: Record<string, number> = { ...FADE_RULE_DEFAULTS };
  for (const part of layersOfRule) {
    if (!part) continue;
    for (const [key, value] of Object.entries(part)) if (typeof value === 'number') merged[key] = value;
  }
  return merged as unknown as FadeRule;
}

export interface StepInput extends RuleInput {
  readonly rule: FadeRule;
  /** `'off'` is the kill switch: nothing fades and everything that has faded comes back. */
  readonly mode: FadeMode;
  /** The time of the event, in milliseconds. */
  readonly now: number;
  readonly rested: Readonly<Record<string, number>>;
}

/**
 * One step of the rule: what fades, what returns and what is re-anchored, from the real depth now. Called after every
 * order and cancel of a market (`server/book-fade.ts`); it does a bounded amount of work (the levels of at most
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

  // -- coming back ----------------------------------------------------------
  // The faded levels whose real depth has gone (all of them, when the fade is off), nearest to the price first.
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
        if (input.mode !== 'off' && supportOf(input.real, level, side) * 100n >= BigInt(rule.inPct) * level.size)
          continue;
        const { lo, hi } = levelTicks(level, side);
        const stale = input.mode !== 'off' && reference !== null && isStale(layer, side, level, reference);
        candidates.push({ layer: i, side, level, stale, distance: Math.abs((lo + hi) / 2 - centre) });
      }
    }
  });
  candidates.sort((x, y) => x.distance - y.distance);

  const bringBack = (list: Candidate[]): FadedLevel[] => {
    const back: FadedLevel[] = [];
    for (const c of list) {
      const before = layers[c.layer];
      const at = before.shelf[c.side].indexOf(c.level);
      if (at < 0 || !putBackLevel(layers, c.layer, c.side, c.level, budget)) continue;
      layers[c.layer] = { ...layers[c.layer], shelf: shelfWithout(before.shelf, c.side, at) };
      back.push(ref(before, c.side, c.level));
    }
    return back;
  };

  // The ones that are stale (an ask at or below the price, a bid at or above it, anything below what its layer has filled)
  // would be sold at a loss until the maker's price meets the book's: the old state costs b·KL. If that is more than a
  // tenth of the reserve nothing else is using, a new layer at the price of the day takes their place instead.
  // Stale needs no trade: the reference is the mid of the whole book, so cancelling one side of the real depth moves it off
  // the layer's price and the faded levels near it are then on the wrong side. The cost is b·KL(book ‖ maker), above 0.
  const stale = candidates.filter((c) => c.stale);
  let anchor: Layer | null = null;
  let staleCost: number | undefined;
  let returnStale = true;
  if (stale.length > 0 && reference !== null) {
    const free = budget > reserve() ? budget - reserve() : 0n;
    const involved = [...new Set(stale.map((c) => c.layer))];
    staleCost = involved.reduce(
      (sum, i) => sum + staleCostMicro(layers[i].b, reference / 100, layerCurvePrice(layers[i])),
      0,
    );
    if (staleCost > (Number(free) * rule.staleCostMaxPct) / 100) {
      returnStale = false;
      if (layers.length < rule.maxLayers) {
        const next = layers.reduce((id, layer) => Math.max(id, layer.id + 1), 0);
        const fresh = layerForReserve(next, free, clampTicks(reference));
        if (fresh && fresh.b >= (b * rule.minDepthPct) / 100) anchor = fresh;
      }
    }
  }
  const eventBase = { referenceTicks: reference, reserveBeforeMicro: worstLoss(input.layers) };
  if (anchor) {
    // The new layer replaces the book's faded levels: they leave the shelves, the reserve they stood for is its own.
    const retired: FadedLevel[] = [];
    for (const c of candidates) {
      const layer = layers[c.layer];
      const at = layer.shelf[c.side].indexOf(c.level);
      if (at < 0) continue;
      retired.push(ref(layer, c.side, c.level));
      layers[c.layer] = { ...layer, shelf: shelfWithout(layer.shelf, c.side, at) };
    }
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
  }

  // -- fading out -----------------------------------------------------------
  if (input.mode === 'auto' && reference !== null) {
    const bothSides =
      sumTicks(input.real.bid, reference - rule.bandTicks, reference) > 0n &&
      sumTicks(input.real.ask, reference, reference + rule.bandTicks) > 0n;
    if (bothSides) {
      const gone: FadedLevel[] = [];
      const before = reserve();
      layers.forEach((layer, i) => {
        for (const side of ['up', 'down'] as const) {
          const levels = side === 'up' ? layer.up : layer.down;
          const filled = filledCount(levels, side === 'up' ? layer.d : -layer.d);
          for (let at = levels.length - 1; at >= filled; at -= 1) {
            const level = levels[at];
            const { lo, hi } = levelTicks(level, side);
            const inBand = hi > reference - rule.bandTicks && lo < reference + rule.bandTicks;
            const inTail = lo >= rule.tailHighTicks || hi <= rule.tailLowTicks;
            if (!inBand || inTail) continue;
            if (supportOf(input.real, level, side) * 100n < BigInt(rule.outPct) * level.size) continue;
            const key = levelKey(layer.id, side, level);
            const since = input.rested[key] ?? now;
            if (now - since < rule.holdMs) {
              rested[key] = since;
              continue;
            }
            const current = layers[i];
            const posted = side === 'up' ? current.up : current.down;
            const index = posted.indexOf(level);
            if (index < 0) continue;
            layers[i] = {
              ...current,
              [side]: without(posted, index),
              shelf:
                side === 'up'
                  ? { up: [...current.shelf.up, level], down: current.shelf.down }
                  : { up: current.shelf.up, down: [...current.shelf.down, level] },
            };
            gone.push(ref(layer, side, level));
          }
        }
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
  }

  return { layers, rested, events, numbers: fadeNumbers({ ...input, layers }, rule) };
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
