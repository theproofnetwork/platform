import type { Book, Level } from '@/lib/book';
import { decodeBook } from '@/lib/book-params';
import { EMPTY_SHELF, type Layer, type Shares } from '@/lib/book-layers';
import {
  FADE_RULE_LIMITS,
  FADE_STEPS,
  NO_STEPS,
  type FadeMode,
  type FadeRuleKey,
  type FadeState,
  type SideSteps,
} from '@/lib/book-fade';

/**
 * The fade's state as text, for `markets.maker_params` (issue #219, `specs/market-maker.md` 7.1, step 10): the book's
 * levels as they stand now, the ones that have faded, the layers a re-anchor added, and what is waiting out the hold.
 * Pure and client-safe, like `lib/book-params.ts`, whose form it extends: a market that never faded keeps the first
 * form (`{"v":1,"up":…,"down":…}`, the levels of the opening) and reads as one layer; the first fade writes this one.
 *
 * `{"v":2,"seq":3,"mode":null,"rule":null,"rested":{"up:3":1764800000000},"layers":[
 *   {"id":0,"anchor":50,"up":[["size","cost"],…],"down":[…],"shelf":{"up":[…],"down":[…]}},
 *   {"id":1,"anchor":80,"b":43400000,"d":"-1200000","up":[…],"down":[…],"shelf":{…}}],"steps":{"up":2,"down":1}}`
 *
 * Layer 0 has no `b` (it is `markets.b`) and no `d`: its position is what the share counts say once the other layers'
 * are taken off (`book-layers.ts` `positionLayerZero`). Every other layer keeps its own. The levels are the stored
 * integers and are never recomputed: a level that is posted or faded is exactly the level the book built.
 */

const VERSION = 2;
/**
 * The text a fade state begins with. The recipe of `lib/book-params.ts` is also version 2 (`{"v":2,"step":…`); the fade
 * form is told from it by `"seq"`, the first key `encodeFade` writes. Anything that asks "has this market faded?" asks this.
 */
export const FADE_PREFIX = '{"v":2,"seq"';
export const isFadeForm = (params: string | null | undefined): params is string =>
  params?.startsWith(FADE_PREFIX) === true;
const MAX_LEVELS = 1_000;
const MAX_LAYERS = 8;
const MAX_REST = 400;
const DIGITS = /^\d{1,18}$/;
const SIGNED = /^-?\d{1,18}$/;

const fail = (what: string): never => {
  throw new RangeError(`book fade: ${what}`);
};

const side = (levels: readonly Level[]): [string, string][] =>
  levels.map((l) => [l.size.toString(), l.cost.toString()]);

/** The stored form of a fade state. */
export function encodeFade(state: FadeState): string {
  return JSON.stringify({
    v: VERSION,
    seq: state.seq,
    at: state.at ?? null,
    mode: state.mode,
    rule: state.rule,
    rested: state.rested,
    layers: state.layers.map((layer, i) => ({
      id: layer.id,
      anchor: layer.anchorTicks,
      ...(i === 0 ? {} : { b: layer.b, d: layer.d.toString() }),
      ...(layer.frozen ? { frozen: true } : {}),
      up: side(layer.up),
      down: side(layer.down),
      shelf: { up: side(layer.shelf.up), down: side(layer.shelf.down) },
    })),
    // The step each side is at (the gradual fade, owner Dec 5); a state written before it has none and reads as 0 and 0.
    steps: state.steps ?? NO_STEPS,
  });
}

function decodeLevels(value: unknown, where: string): Level[] {
  if (!Array.isArray(value) || value.length > MAX_LEVELS) return fail(`${where} is not a list of levels`);
  return value.map((entry, i) => {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      !DIGITS.test(String(entry[0])) ||
      !DIGITS.test(String(entry[1]))
    ) {
      return fail(`${where} level ${i} is not a size and a cost`);
    }
    const size = BigInt(entry[0]);
    const cost = BigInt(entry[1]);
    if (size < 1n || cost > size) return fail(`${where} level ${i} has a size of ${size} and a cost of ${cost}`);
    return { size, cost };
  });
}

function decodeMode(value: unknown): FadeMode | null {
  if (value === null || value === undefined) return null;
  return value === 'off' || value === 'auto' ? value : fail('mode is off or auto');
}

function decodeRule(value: unknown): FadeState['rule'] {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return fail('rule is an object');
  const out: Partial<Record<FadeRuleKey, number>> = {};
  for (const key of Object.keys(FADE_RULE_LIMITS) as FadeRuleKey[]) {
    const v = (value as Record<string, unknown>)[key];
    if (v === undefined) continue;
    const { min, max } = FADE_RULE_LIMITS[key];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
      return fail(`rule.${key} is a whole number from ${min} to ${max}`);
    out[key] = v;
  }
  return out;
}

function decodeSteps(value: unknown): SideSteps {
  if (value === null || value === undefined) return NO_STEPS;
  if (typeof value !== 'object' || Array.isArray(value)) return fail('steps is an object');
  const v = value as Record<string, unknown>;
  const one = (key: 'up' | 'down'): number => {
    const n = v[key] ?? 0;
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= FADE_STEPS
      ? n
      : fail(`steps.${key} is a whole number from 0 to ${FADE_STEPS}`);
  };
  return { up: one('up'), down: one('down') };
}

/** A book that never faded, as one layer anchored at 50%: the first form's reading. */
export function stateOfBook(book: Book): FadeState {
  return {
    layers: [{ id: 0, anchorTicks: 50, b: book.b, up: book.up, down: book.down, shelf: EMPTY_SHELF, d: 0n }],
    rested: {},
    steps: NO_STEPS,
    seq: 0,
    mode: null,
    rule: null,
  };
}

/**
 * The state stored in `text`, for a market of size `b`: the first form (the levels of the opening) or this one. Throws a
 * `RangeError` for anything else.
 */
export function decodeFade(text: string, b: number): FadeState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail('the stored state is not JSON');
  }
  if (!parsed || typeof parsed !== 'object') return fail('the stored state is not an object');
  const obj = parsed as Record<string, unknown>;
  if (obj.v === 1) {
    return stateOfBook({ b, up: decodeLevels(obj.up, 'up'), down: decodeLevels(obj.down, 'down') });
  }
  // The recipe a market opens with (also version 2, without layers) is one layer of the levels it builds, and so is
  // the recipe of a market that moved from the LMSR (version 3, anchored at its position: `lib/book-anchor.ts`).
  if ((obj.v === VERSION || obj.v === 3) && obj.layers === undefined) return stateOfBook(decodeBook(text, b));
  if (obj.v !== VERSION) return fail('the stored state is of a version this server does not know');
  if (!Array.isArray(obj.layers) || obj.layers.length < 1 || obj.layers.length > MAX_LAYERS)
    return fail('layers is a list of 1 to 8');
  const layers: Layer[] = obj.layers.map((raw: unknown, i: number): Layer => {
    if (!raw || typeof raw !== 'object') return fail(`layer ${i} is not an object`);
    const l = raw as Record<string, unknown>;
    const anchor = l.anchor;
    if (typeof anchor !== 'number' || !Number.isInteger(anchor) || anchor < 1 || anchor > 99)
      return fail(`layer ${i} has no anchor`);
    const id = l.id;
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 0) return fail(`layer ${i} has no id`);
    let layerB = b;
    let d = 0n;
    if (i > 0) {
      if (typeof l.b !== 'number' || !(l.b > 0) || !Number.isFinite(l.b)) return fail(`layer ${i} has no size`);
      layerB = l.b;
      if (!SIGNED.test(String(l.d))) return fail(`layer ${i} has no position`);
      d = BigInt(String(l.d));
    }
    const shelf = (l.shelf ?? {}) as { up?: unknown; down?: unknown };
    return {
      id,
      anchorTicks: anchor,
      b: layerB,
      up: decodeLevels(l.up, `layer ${i} up`),
      down: decodeLevels(l.down, `layer ${i} down`),
      shelf: {
        up: decodeLevels(shelf.up ?? [], `layer ${i} shelf up`),
        down: decodeLevels(shelf.down ?? [], `layer ${i} shelf down`),
      },
      d,
      ...(l.frozen === true ? { frozen: true } : {}),
    };
  });
  const rested: Record<string, number> = {};
  if (obj.rested !== undefined && obj.rested !== null) {
    if (typeof obj.rested !== 'object' || Array.isArray(obj.rested)) return fail('rested is an object');
    const entries = Object.entries(obj.rested as Record<string, unknown>);
    if (entries.length > MAX_REST) return fail('too many pending fades');
    for (const [key, value] of entries) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fail('a pending fade has no time');
      rested[key] = value;
    }
  }
  const seq =
    typeof obj.seq === 'number' && Number.isInteger(obj.seq) && obj.seq >= 0 ? obj.seq : fail('seq is a whole number');
  const at = typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : null;
  return {
    layers,
    rested,
    steps: decodeSteps(obj.steps),
    seq,
    at,
    mode: decodeMode(obj.mode),
    rule: decodeRule(obj.rule),
  };
}

/**
 * The layers with every position set from the share counts: layer 0 is what is left of `q_yes − q_no` once the other
 * layers' positions are taken off (`Σ d_i = q_yes − q_no`, `book-layers.ts` `positionsConsistent`).
 */
export function positionLayerZero(layers: readonly Layer[], q: Shares): Layer[] {
  const others = layers.slice(1).reduce((sum, layer) => sum + layer.d, 0n);
  return layers.map((layer, i) => (i === 0 ? { ...layer, d: q.yes - q.no - others } : layer));
}
