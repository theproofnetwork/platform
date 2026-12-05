import { asc, desc, eq, inArray, like, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { bookFadeEvents, markets, outcomes, settings, type Account, type Market } from '@/db/schema';
import {
  FADE_RULE_DEFAULTS,
  FADE_RULE_LIMITS,
  NO_DEPTH,
  effectiveRule,
  NO_STEPS,
  fadeNumbers,
  levelTicks,
  publicLevels,
  pulledAt,
  stepRank,
  stepFade,
  validRule,
  type FadeMode,
  type FadeRule,
  type FadeRuleKey,
  type FadeState,
  type PublicLevel,
  type RealDepth,
  type SideSteps,
} from '@/lib/book-fade';
import { FADE_PREFIX, decodeFade, isFadeForm, encodeFade, positionLayerZero } from '@/lib/book-fade-params';
import { budgetOf, filledCount, layerReserve, worstLoss, type Layer, type Side } from '@/lib/book-layers';
import { EngineError } from './errors';
import * as events from './events';
import type { Db, Executor } from './ledger';
import { runForMarket } from './market-runner';
import { getMaker, type MakerState } from './makers';
import { storeReference } from './reference';

/**
 * The reversible fade of the book, the part that touches the database (issue #219, `specs/market-maker.md` 7.1 and step
 * 10; the rule itself, in integers, is `lib/book-fade.ts`). A fade moves no money: the maker's account holds the same
 * pool before and after, because withdrawing an unfilled level changes neither its position nor its cash, and nothing is
 * refunded early. What changes is the state kept with the market's levels (`markets.maker_params`, `lib/book-fade-params.ts`)
 * and, for the audit, a row in `book_fade_events`. So the money model has nothing to add to its stores, and no ledger row
 * goes with an event; `money:check` and the property tests hold the pool, the budget and the share counts to the rule.
 *
 * ## Where it runs
 *
 * After every order of a book market, inside the order's transaction and under the market's lock (so the one writer per
 * market of section 4 is also the one writer of the fade), and after every cancel of a resting order (it is the same
 * call, {@link runFade}): the rule is run on what the real book holds now and the state written if it changed. The work
 * is bounded (the levels of at most `maxLayers` layers), and the reads are the settings (one query) and the real depth
 * (one query, {@link realDepth}); a market whose real book is empty and which has nothing faded stops after those.
 * A failure of the fade never fails the order: it is logged, the state stays as it was, and the order goes on.
 *
 * ## Settings
 *
 * `book_fade`, `off` or `auto` (the default): `off` is the kill switch, nothing fades and everything that has faded
 * comes back at the old state. `book_fade_rule`: the band (99, the whole side, unless an admin keeps the tails), the two
 * thresholds of the gradual steps and the hold of the rule. Both can be
 * overridden for one market (`setMarketFade`), which is kept with the market's state.
 */

export const BOOK_FADE_KEY = 'book_fade';
export const BOOK_FADE_RULE_KEY = 'book_fade_rule';
export const DEFAULT_FADE_MODE: FadeMode = 'auto';

/** The part of the rule an admin sets, as the API names it: the hold is in seconds. */
export interface RuleSetting {
  bandTicks: number;
  outPct: number;
  inPct: number;
  holdSeconds: number;
}

type RulePatch = Partial<Pick<FadeRule, FadeRuleKey>>;

const toApi = (rule: FadeRule): RuleSetting => ({
  bandTicks: rule.bandTicks,
  outPct: rule.outPct,
  inPct: rule.inPct,
  holdSeconds: Math.round(rule.holdMs / 1000),
});

/** The setting's object as the rule's patch: only the keys that are valid numbers, the hold in milliseconds. */
function ruleOf(value: unknown): RulePatch {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const v = value as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const key of ['bandTicks', 'outPct', 'inPct'] as const) {
    const n = v[key];
    const { min, max } = FADE_RULE_LIMITS[key];
    if (typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max) out[key] = n;
  }
  const hold = v.holdSeconds;
  if (typeof hold === 'number' && Number.isInteger(hold) && hold >= 0 && hold * 1000 <= FADE_RULE_LIMITS.holdMs.max) {
    out.holdMs = hold * 1000;
  }
  return out;
}

export interface FadeSettings {
  mode: FadeMode;
  /** What the setting says of the rule; the rest is the default. */
  rule: RulePatch;
}

/** Both settings in one query: a row that is not a valid value counts as the default, so a mistake cannot stop trading. */
export async function getFadeSettings(ex: Executor = getDb()): Promise<FadeSettings> {
  const rows = await ex
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, [BOOK_FADE_KEY, BOOK_FADE_RULE_KEY]));
  const mode = rows.find((r) => r.key === BOOK_FADE_KEY)?.value;
  const rule = ruleOf(rows.find((r) => r.key === BOOK_FADE_RULE_KEY)?.value);
  const merged = effectiveRule(rule);
  return {
    mode: mode === 'off' || mode === 'auto' ? mode : DEFAULT_FADE_MODE,
    // A rule whose thresholds are inverted is no rule: the defaults hold.
    rule: validRule(merged) ? rule : {},
  };
}

/** Whether a rule patch is acceptable on top of the defaults: in range, `inPct` below `outPct`. */
export function acceptableRule(patch: RulePatch, base: RulePatch = {}): boolean {
  return validRule(effectiveRule(base, patch));
}

/**
 * The rule in force for a market: the defaults, the setting, then the market's own. A market's own rule that the
 * setting has since made invalid (an `outPct` set below the market's `inPct`: no hysteresis, so the quotes would flap)
 * is set aside, and the setting holds (#219 money review).
 */
export function marketRule(setting: RulePatch, own: RulePatch | null | undefined): FadeRule {
  const merged = effectiveRule(setting, own);
  return validRule(merged) ? merged : effectiveRule(setting);
}

/** The rule as the API gives it (the hold in seconds) as the rule's patch (the hold in milliseconds). */
export const ruleFromApi = (value: Partial<RuleSetting>): RulePatch => ruleOf(value);

/** What the API accepts for each number of the rule, the hold in seconds. */
export const FADE_ALLOWED = {
  bandTicks: FADE_RULE_LIMITS.bandTicks,
  outPct: FADE_RULE_LIMITS.outPct,
  inPct: FADE_RULE_LIMITS.inPct,
  holdSeconds: { min: FADE_RULE_LIMITS.holdMs.min / 1000, max: FADE_RULE_LIMITS.holdMs.max / 1000 },
} as const;

// ---------------------------------------------------------------------------
// the real depth
// ---------------------------------------------------------------------------

/**
 * The real resting depth of a market by YES price in whole percent, what the rule weighs the maker's levels against:
 * the sizes of the others' orders, a sum with no account on it. This is the one place that reads resting orders; the
 * limit orders of step 8 (`resting_orders`, `depthByLevel`) are not in this branch yet, so until they are there is no real
 * depth and nothing fades. `depthSource.read` is the seam: step 8 puts its read of the resting orders there, and the
 * integration tests put a market's depth there ({@link FadeOptions.depth} gives it to one call).
 */
export const depthSource: { read: (ex: Executor, marketId: string) => Promise<RealDepth> } = {
  read: async () => NO_DEPTH,
};

export const realDepth = (ex: Executor, marketId: string): Promise<RealDepth> => depthSource.read(ex, marketId);

// ---------------------------------------------------------------------------
// one step in a transaction
// ---------------------------------------------------------------------------

export interface FadeOptions {
  /** The real depth, when the caller has it; else {@link realDepth} reads it. */
  depth?: RealDepth;
  /** The time of the event, in milliseconds; now by default. */
  now?: number;
  /** The last trade's YES price in whole percent, for the reference price of a book with no two sides. */
  lastTicks?: number | null;
}

const shares = (state: MakerState): { yes: bigint; no: bigint } => ({
  yes: BigInt(state.q[0]),
  no: BigInt(state.q[1]),
});

const sameRested = (a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): boolean => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

const sameSteps = (a: SideSteps, b: SideSteps): boolean => a.up === b.up && a.down === b.down;

const hasShelf = (state: FadeState): boolean =>
  state.layers.some((l) => l.shelf.up.length > 0 || l.shelf.down.length > 0);

const isEmpty = (depth: RealDepth): boolean => depth.bid.size === 0 && depth.ask.size === 0;

/** What the market's last price is, for the reference price when its book has no two sides: its headline, in whole percent. */
function lastTicksOf(market: Pick<Market, 'headline'>): number | null {
  const h = market.headline;
  return h != null && h > 0 && h < 1 ? Math.round(h * 100) : null;
}

/**
 * Runs the rule once for a book market, in the caller's transaction and under the market's lock, with the maker's state
 * as it is after the order (`state`: the share counts and the params the engine is about to store). Returns the params
 * to store if the fade changed anything (and has written its audit rows), else `null`. Never throws: a failure is
 * logged and the market's state stays as it was.
 */
export async function runFade(
  tx: Executor,
  market: Pick<Market, 'id' | 'maker' | 'b' | 'status' | 'headline'>,
  state: MakerState,
  orderCount: number,
  options: FadeOptions = {},
): Promise<string | null> {
  if (market.maker !== 'book' || market.status !== 'open' || !state.params) return null;
  const params = state.params;
  try {
    // All of it in a savepoint (#219 money review): a database error in the fade (a read of the depth or the settings,
    // the audit rows) rolls back to here, and the order's own transaction goes on with the state as it was.
    return await tx.transaction(async (sp) => {
      const fade = decodeFade(params, market.b);
      const setting = await getFadeSettings(sp);
      const mode = fade.mode ?? setting.mode;
      const shelved = hasShelf(fade);
      const steps = fade.steps ?? NO_STEPS;
      // A step left over is cleared too: else turning the fade back on would pull at that step with no hold.
      if (mode === 'off' && !shelved && sameSteps(steps, NO_STEPS)) return null;
      const real = options.depth ?? (await realDepth(sp, market.id));
      if (isEmpty(real) && !shelved && Object.keys(fade.rested).length === 0 && sameSteps(steps, NO_STEPS)) return null;
      const q = shares(state);
      const layers = positionLayerZero(fade.layers, q);
      const step = stepFade({
        b: market.b,
        layers,
        real,
        rule: marketRule(setting.rule, fade.rule),
        mode,
        now: options.now ?? Date.now(),
        rested: fade.rested,
        steps,
        lastTicks: options.lastTicks ?? lastTicksOf(market),
      });
      if (step.events.length === 0 && sameRested(step.rested, fade.rested) && sameSteps(step.steps, steps)) return null;
      const rows = step.events.map((e, i) => ({
        marketId: market.id,
        seq: fade.seq + i + 1,
        kind: e.kind,
        orderCount,
        referenceTicks: e.referenceTicks,
        levels: e.levels.map((l) => ({
          layer: l.layer,
          side: l.side,
          sizeMicro: l.sizeMicro.toString(),
          costMicro: l.costMicro.toString(),
          lo: l.lo,
          hi: l.hi,
        })),
        layer: e.layer ? { ...e.layer, reserveMicro: e.layer.reserveMicro.toString() } : null,
        staleCostMicro: e.staleCostMicro === undefined ? null : BigInt(Math.ceil(e.staleCostMicro)),
        reserveBeforeMicro: e.reserveBeforeMicro,
        reserveAfterMicro: e.reserveAfterMicro,
      }));
      if (rows.length > 0) await sp.insert(bookFadeEvents).values(rows);
      return encodeFade({
        ...fade,
        layers: step.layers,
        rested: step.rested,
        steps: step.steps,
        seq: fade.seq + step.events.length,
        at: step.events.length > 0 ? (options.now ?? Date.now()) : (fade.at ?? null),
      });
    });
  } catch (err) {
    failures += 1;
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'book fade failed; the order went on',
        marketId: market.id,
        failures,
        error: String(err),
      }),
    );
    return null;
  }
}

let failures = 0;
/** How many times the fade failed since this process started: a number to alarm on, never more than 0 in a healthy one. */
export const fadeFailures = (): number => failures;

// ---------------------------------------------------------------------------
// outside an order: a cancel, an admin's change, the kill switch
// ---------------------------------------------------------------------------

async function lockedMarket(tx: Executor, marketId: string): Promise<Market> {
  const [market] = await tx.select().from(markets).where(eq(markets.id, marketId)).for('update');
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  return market;
}

async function stateOfMarket(tx: Executor, market: Market): Promise<MakerState> {
  const rows = await tx.select().from(outcomes).where(eq(outcomes.marketId, market.id)).orderBy(asc(outcomes.ordinal));
  return getMaker(market.maker).stateOf(
    market.b,
    rows.map((r) => r.sharesMicro),
    market.makerParams,
  );
}

/**
 * Runs the rule for one market in its own transaction (or in `tx`), under its lock: for the cancel of a resting order,
 * which takes the same lock first, and for an admin's change. Writes the new state if it changed; returns whether it did.
 */
export async function fadeMarket(
  marketId: string,
  options: FadeOptions = {},
  database: Db | Executor = getDb(),
): Promise<boolean> {
  const run = async (tx: Executor): Promise<boolean> => {
    const market = await lockedMarket(tx, marketId);
    if (market.maker !== 'book' || market.status !== 'open') return false;
    const state = await stateOfMarket(tx, market);
    const params = await runFade(tx, market, state, market.orderCount, options);
    if (params === null || params === market.makerParams) return false;
    await tx.update(markets).set({ makerParams: params }).where(eq(markets.id, marketId));
    await storeReference(tx, marketId);
    return true;
  };
  return 'transaction' in database ? (database as Db).transaction(run) : run(database);
}

/**
 * Changes a market's own fade: its mode (`null` goes back to the setting) and its rule (`null` back to the setting's), and
 * runs the rule at once, so that `off` brings the book back now and not at the next order. Admin only (the handler checks).
 */
export async function setMarketFade(
  marketId: string,
  patch: { mode?: FadeMode | null; rule?: RulePatch | null },
  by: Account,
  database: Db = getDb(),
  options: FadeOptions = {},
): Promise<void> {
  await database.transaction(async (tx) => {
    const market = await lockedMarket(tx, marketId);
    if (market.maker !== 'book') throw new EngineError('invalid_market', 'this market has no book');
    if (!market.makerParams) throw new EngineError('invalid_market', 'this market has no stored book');
    const state = await stateOfMarket(tx, market);
    const fade = decodeFade(market.makerParams, market.b);
    const rule = patch.rule === undefined ? fade.rule : patch.rule;
    // Only a new rule is checked: a change of the mode alone keeps the stored rule as it is, whatever the setting is now.
    if (patch.rule && !acceptableRule(patch.rule, (await getFadeSettings(tx)).rule)) {
      throw new EngineError('invalid_market', 'the rule is out of range: inPct must be below outPct');
    }
    const next: FadeState = { ...fade, mode: patch.mode === undefined ? fade.mode : patch.mode, rule };
    const text = encodeFade(next);
    await tx.update(markets).set({ makerParams: text }).where(eq(markets.id, marketId));
    if (market.status === 'open') {
      const params = await runFade(tx, market, { ...state, params: text }, market.orderCount, options);
      if (params !== null) await tx.update(markets).set({ makerParams: params }).where(eq(markets.id, marketId));
      await storeReference(tx, marketId);
    }
  });
  events.log('settings.changed', { accountId: by.id, marketId });
}

/** Changes the two settings, for `by`, an admin; what is left out stays. Returns them as they are then. */
export async function setFadeSettings(
  patch: { mode?: FadeMode; rule?: Partial<RuleSetting> },
  by: Account,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<FadeSettings> {
  const current = await getFadeSettings(database);
  const changes: [string, unknown][] = [];
  if (patch.mode !== undefined) changes.push([BOOK_FADE_KEY, patch.mode]);
  if (patch.rule !== undefined) {
    const asRule = ruleOf({ ...toApi(effectiveRule(current.rule)), ...patch.rule });
    if (!acceptableRule(asRule)) throw new EngineError('invalid_market', 'the rule is out of range');
    const inverted = await settingInverts(patch.rule, database);
    if (inverted) throw new EngineError('invalid_market', inverted);
    changes.push([
      BOOK_FADE_RULE_KEY,
      {
        bandTicks: asRule.bandTicks ?? FADE_RULE_DEFAULTS.bandTicks,
        outPct: asRule.outPct ?? FADE_RULE_DEFAULTS.outPct,
        inPct: asRule.inPct ?? FADE_RULE_DEFAULTS.inPct,
        holdSeconds: Math.round((asRule.holdMs ?? FADE_RULE_DEFAULTS.holdMs) / 1000),
      },
    ]);
  }
  if (changes.length > 0) {
    await database.transaction(async (tx) => {
      for (const [key, value] of changes) {
        await tx
          .insert(settings)
          .values({ key, value, updatedAt: now, updatedBy: by.id })
          .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now, updatedBy: by.id } });
      }
    });
    events.log('settings.changed', { accountId: by.id });
    // The kill switch applies now: every open market that has faded gets its book back, one transaction each.
    if (patch.mode === 'off') await restoreFadedMarkets(database);
  }
  return getFadeSettings(database);
}

/**
 * Why a change of the setting's rule would make a market's own rule invalid (its inPct at or above the new outPct),
 * naming the markets, or `null` when it would not: such a change is refused, their own rule has to change first (#219
 * money review). The route says it as a validation error; `setFadeSettings` refuses it too.
 */
export async function settingInverts(
  patch: Partial<RuleSetting>,
  database: Db | Executor = getDb(),
): Promise<string | null> {
  const current = await getFadeSettings(database);
  const asRule = ruleOf({ ...toApi(effectiveRule(current.rule)), ...patch });
  const inverted = await invertedOverrides(asRule, database);
  if (inverted.length === 0) return null;
  return `the rule is out of range for ${inverted.length} market${inverted.length === 1 ? '' : 's'} with a rule of their own (${inverted.slice(0, 5).join(', ')}): change theirs first`;
}

/** The slugs of the open book markets whose own rule would be invalid on top of the setting `rule`. */
async function invertedOverrides(rule: RulePatch, database: Executor): Promise<string[]> {
  const rows = await database
    .select({ slug: markets.slug, b: markets.b, params: markets.makerParams })
    .from(markets)
    .where(
      sql`${markets.maker} = 'book' and ${markets.status} = 'open' and ${like(markets.makerParams, `${FADE_PREFIX}%`)}`,
    );
  const out: string[] = [];
  for (const row of rows) {
    try {
      const own = decodeFade(row.params!, row.b).rule;
      if (own && !validRule(effectiveRule(rule, own))) out.push(row.slug);
    } catch {
      // An unreadable state has no rule to keep.
    }
  }
  return out;
}

/** Every open book market with a faded state: the ones the kill switch has to restore. */
export async function fadedMarketIds(database: Executor = getDb()): Promise<string[]> {
  const rows = await database
    .select({ id: markets.id })
    .from(markets)
    .where(
      sql`${markets.maker} = 'book' and ${markets.status} = 'open' and ${like(markets.makerParams, `${FADE_PREFIX}%`)}`,
    );
  return rows.map((r) => r.id);
}

/** Runs the rule (now with the mode `off`, if that is the setting) for every market that has faded. Returns how many changed. */
export async function restoreFadedMarkets(database: Db = getDb()): Promise<number> {
  let changed = 0;
  for (const id of await fadedMarketIds(database)) {
    // Through the market runner (#363), one market at a time; never inside a market's own turn.
    if (await runForMarket(id, fadeMarket, id, {}, database)) changed += 1;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// what is read: the admin's view, the public book
// ---------------------------------------------------------------------------

export interface FadeLayerView {
  id: number;
  anchorTicks: number;
  /** The layer's size parameter `b`, in micro-units (a float, as `markets.b` is). */
  b: number;
  /** Net micro-shares of YES the layer has sold (negative: NO). */
  positionMicro: bigint;
  posted: { up: number; down: number };
  faded: { up: number; down: number };
  /** The worst loss of the layer's posted levels, in micro-units. */
  reserveMicro: bigint;
}

export interface FadePending {
  layer: number;
  side: 'ask' | 'bid';
  lowTicks: number;
  highTicks: number;
  sizeMicro: bigint;
  /** When the real depth near it was first seen, and when it has rested long enough, in milliseconds since the epoch. */
  since: number;
  dueAt: number;
}

export interface FadeEventView {
  seq: number;
  at: Date;
  kind: 'out' | 'in' | 'reanchor' | 'retire' | 'restore';
  orderCount: number;
  referenceTicks: number | null;
  levels: number;
  layer: { id: number; anchorTicks: number; b: number; reserveMicro: string } | null;
  staleCostMicro: bigint | null;
  reserveBeforeMicro: bigint;
  reserveAfterMicro: bigint;
}

export interface BookFadeView {
  marketId: string;
  slug: string;
  /** Whether the market has a book at all: false for an LMSR market, and nothing else is set then. */
  applies: boolean;
  maker: string;
  status: string;
  /** What is in force: the market's own mode, else the setting. */
  mode: FadeMode;
  modeSource: 'setting' | 'market';
  setting: FadeMode;
  override: { mode: FadeMode | null; rule: RuleSetting | null };
  rule: RuleSetting;
  /** `whole`: nothing faded; `faded`: levels are out; `layered`: a re-anchor added a layer. */
  state: 'whole' | 'faded' | 'layered';
  referenceTicks: number | null;
  bandLowTicks: number | null;
  bandHighTicks: number | null;
  depth: { bStarMicro: number; realBidBMicro: number; realAskBMicro: number; realBMicro: number; makerBMicro: number };
  money: {
    budgetMicro: bigint;
    exposureMicro: bigint;
    postedReserveMicro: bigint;
    reserveMicro: bigint;
    headroomMicro: bigint;
  };
  thresholds: {
    outPct: number;
    inPct: number;
    holdSeconds: number;
    staleCostMaxPct: number;
    minDepthPct: number;
    maxLayers: number;
  };
  layers: FadeLayerView[];
  pending: FadePending[];
  levels: PublicLevel[];
  events: FadeEventView[];
}

const EVENTS_SHOWN = 20;

const layerView = (layer: Layer): FadeLayerView => ({
  id: layer.id,
  anchorTicks: layer.anchorTicks,
  b: layer.b,
  positionMicro: layer.d,
  posted: { up: layer.up.length, down: layer.down.length },
  faded: { up: layer.shelf.up.length, down: layer.shelf.down.length },
  reserveMicro: layerReserve(layer),
});

/** One market's fade as the admin reads it. Read-only. */
export async function readBookFade(
  marketId: string,
  database: Db = getDb(),
  options: FadeOptions = {},
): Promise<BookFadeView> {
  const [market] = await database.select().from(markets).where(eq(markets.id, marketId));
  if (!market) throw new EngineError('not_found', `no market ${marketId}`);
  const setting = await getFadeSettings(database);
  const base = {
    marketId,
    slug: market.slug,
    maker: market.maker,
    status: market.status,
    setting: setting.mode,
  };
  if (market.maker !== 'book' || !market.makerParams) {
    const rule = effectiveRule(setting.rule);
    return {
      ...base,
      applies: false,
      mode: setting.mode,
      modeSource: 'setting',
      override: { mode: null, rule: null },
      rule: toApi(rule),
      state: 'whole',
      referenceTicks: null,
      bandLowTicks: null,
      bandHighTicks: null,
      depth: { bStarMicro: market.b, realBidBMicro: 0, realAskBMicro: 0, realBMicro: 0, makerBMicro: market.b },
      money: { budgetMicro: 0n, exposureMicro: 0n, postedReserveMicro: 0n, reserveMicro: 0n, headroomMicro: 0n },
      thresholds: thresholdsOf(rule),
      layers: [],
      pending: [],
      levels: [],
      events: [],
    };
  }
  const state = await stateOfMarket(database, market);
  const fade = decodeFade(market.makerParams, market.b);
  const q = shares(state);
  const layers = positionLayerZero(fade.layers, q);
  const rule = marketRule(setting.rule, fade.rule);
  const real = options.depth ?? (await realDepth(database, marketId));
  const numbers = fadeNumbers({ b: market.b, layers, real, lastTicks: lastTicksOf(market) }, rule);
  // The steps waiting out their hold (`side:k`), as the levels each would pull: the unfilled ones of its rank.
  const pending: FadePending[] = [];
  const reference = numbers.referenceTicks;
  for (const [key, since] of Object.entries(fade.rested)) {
    const [side, k] = key.split(':') as [Side, string];
    const step = Number(k);
    if ((side !== 'up' && side !== 'down') || !Number.isInteger(step) || reference === null) continue;
    for (const layer of layers) {
      const levels = layer[side];
      const filled = filledCount(levels, side === 'up' ? layer.d : -layer.d);
      for (const level of levels.slice(filled)) {
        const { lo, hi } = levelTicks(level, side);
        if (stepRank(lo) !== step - 1 || !pulledAt(level, side, step, reference, rule)) continue;
        pending.push({
          layer: layer.id,
          side: side === 'up' ? 'ask' : 'bid',
          lowTicks: lo,
          highTicks: hi,
          sizeMicro: level.size,
          since,
          dueAt: since + rule.holdMs,
        });
      }
    }
  }
  const rows = await database
    .select()
    .from(bookFadeEvents)
    .where(eq(bookFadeEvents.marketId, marketId))
    .orderBy(desc(bookFadeEvents.seq))
    .limit(EVENTS_SHOWN);
  const mode = fade.mode ?? setting.mode;
  return {
    ...base,
    applies: true,
    mode,
    modeSource: fade.mode ? 'market' : 'setting',
    override: { mode: fade.mode, rule: fade.rule ? toApi(effectiveRule(fade.rule)) : null },
    rule: toApi(rule),
    state: layers.length > 1 ? 'layered' : hasShelf(fade) ? 'faded' : 'whole',
    referenceTicks: numbers.referenceTicks,
    bandLowTicks: numbers.bandLowTicks,
    bandHighTicks: numbers.bandHighTicks,
    depth: {
      bStarMicro: numbers.bStar,
      realBidBMicro: numbers.realBidB,
      realAskBMicro: numbers.realAskB,
      realBMicro: numbers.realB,
      makerBMicro: numbers.makerB,
    },
    money: {
      budgetMicro: numbers.budgetMicro,
      exposureMicro: numbers.exposureMicro,
      postedReserveMicro: numbers.postedMicro,
      reserveMicro: numbers.reserveMicro,
      headroomMicro: numbers.headroomMicro,
    },
    thresholds: thresholdsOf(rule),
    layers: layers.map(layerView),
    pending,
    levels: publicLevels(layers),
    events: rows.reverse().map((r) => ({
      seq: r.seq,
      at: r.createdAt,
      kind: r.kind,
      orderCount: r.orderCount,
      referenceTicks: r.referenceTicks,
      levels: r.levels.length,
      layer: r.layer as FadeEventView['layer'],
      staleCostMicro: r.staleCostMicro,
      reserveBeforeMicro: r.reserveBeforeMicro,
      reserveAfterMicro: r.reserveAfterMicro,
    })),
  };
}

const thresholdsOf = (rule: FadeRule): BookFadeView['thresholds'] => ({
  outPct: rule.outPct,
  inPct: rule.inPct,
  holdSeconds: Math.round(rule.holdMs / 1000),
  staleCostMaxPct: rule.staleCostMaxPct,
  minDepthPct: rule.minDepthPct,
  maxLayers: rule.maxLayers,
});

export interface FadeListItem {
  marketId: string;
  slug: string;
  status: string;
  state: 'whole' | 'faded' | 'layered';
  mode: FadeMode;
  modeSource: 'setting' | 'market';
  layers: number;
  fadedLevels: number;
  reserveMicro: bigint;
  headroomMicro: bigint;
  events: number;
}

/**
 * The open book markets that have faded or have a setting of their own, the ones with the most events first, at most
 * `limit`, and the settings. Read-only.
 */
export async function listBookFade(
  database: Db = getDb(),
  limit = 200,
): Promise<{ mode: FadeMode; rule: RuleSetting; items: FadeListItem[] }> {
  const setting = await getFadeSettings(database);
  const rows = await database
    .select()
    .from(markets)
    .where(sql`${markets.maker} = 'book' and ${like(markets.makerParams, `${FADE_PREFIX}%`)}`)
    .orderBy(desc(markets.lastTradeAt))
    .limit(limit);
  const items: FadeListItem[] = [];
  for (const market of rows) {
    const fade = decodeFade(market.makerParams!, market.b);
    const layers = fade.layers;
    // The worst loss of the posted levels does not depend on the positions, so the list needs no share counts.
    const reserve = worstLoss(layers);
    const budget = budgetOf(market.b);
    items.push({
      marketId: market.id,
      slug: market.slug,
      status: market.status,
      state: layers.length > 1 ? 'layered' : hasShelf(fade) ? 'faded' : 'whole',
      mode: fade.mode ?? setting.mode,
      modeSource: fade.mode ? 'market' : 'setting',
      layers: layers.length,
      fadedLevels: layers.reduce((n, l) => n + l.shelf.up.length + l.shelf.down.length, 0),
      reserveMicro: reserve,
      headroomMicro: budget > reserve ? budget - reserve : 0n,
      events: fade.seq,
    });
  }
  items.sort((a, b) => b.events - a.events);
  return { mode: setting.mode, rule: toApi(effectiveRule(setting.rule)), items };
}

/**
 * What anyone may see of a market's fade: whether the maker's levels are all there, some are taken back while real orders
 * give the depth, or the maker re-anchored. No exposure, reserve or depth numbers. A faded level shows on the public book
 * as a level with nothing from the maker. Read from the stored state alone, so it needs no query.
 */
export interface MakerFadeView {
  state: 'whole' | 'faded' | 'layered';
  /** When the state last changed, `null` while it never has. */
  since: Date | null;
  reason: 'real_depth' | 'reanchored' | null;
}

export function makerState(market: Pick<Market, 'maker' | 'makerParams' | 'b'>): MakerFadeView {
  const whole: MakerFadeView = { state: 'whole', since: null, reason: null };
  if (market.maker !== 'book' || !market.makerParams || !isFadeForm(market.makerParams)) return whole;
  try {
    const fade = decodeFade(market.makerParams, market.b);
    const since = fade.at != null ? new Date(fade.at) : null;
    if (fade.layers.length > 1) return { state: 'layered', since, reason: 'reanchored' };
    return hasShelf(fade) ? { state: 'faded', since, reason: 'real_depth' } : { state: 'whole', since, reason: null };
  } catch {
    return whole;
  }
}
