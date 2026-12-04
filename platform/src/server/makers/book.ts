import { bForCollateral, buildBook, maxLossMicro, reach, type Book } from '@/lib/book';
import { BeyondBookError, bookValue, orderCostMicro } from '@/lib/book-order';
import { levelsOf } from '@/lib/book-levels';
import { decodeFade, encodeFade, positionLayerZero } from '@/lib/book-fade-params';
import { layerCurvePrice } from '@/lib/book-fade';
import { offersOf, poolExact, quoteLayers, ratFloor, type Direction, type Layer } from '@/lib/book-layers';
import { decodeBook, encodeBook } from '@/lib/book-params';
import { BOOK_UI } from '@/lib/book-ui';
import { costToMicro, microToFloat } from '@/lib/money';
import { EngineError } from '../errors';
import type { MakerState, MarketMaker } from './types';

/**
 * The book, the platform's second market maker (issue #219, `specs/market-maker.md` sections 3, 4 and 9 step 7): the
 * LMSR cut into 1% levels. A level sells a stretch of shares at one price; the cash the maker holds is the LMSR's at
 * every level boundary and the chord of it in between, never less (the bridge lemma, `lib/book.ts`). So its loss is
 * at most `b·ln 2` and the creator's collateral `K = b·ln 2` covers it, as for the LMSR.
 *
 * - **The levels are stored.** They are computed once, when the market opens (`open`), and kept as integers in
 *   `markets.maker_params` (`lib/book-params.ts`); every price after that is integer arithmetic on them
 *   (`lib/book-order.ts`), and no float is evaluated on the trade path but the price shown (the curve's, 5 of the
 *   spec). A state with no stored levels (the conformance tests) is priced from the book built from `b`.
 * - **The pool.** `b·ln 2 + min(q) + P(|d|)`: the collateral, the pairs set aside (a pair is one unit, as for every
 *   maker) and the chord of the LMSR's cash for the net position `d = q_yes − q_no`. An order costs the change of it,
 *   rounded up once, so the pool is the value plus at most one micro-unit for each order (`types.ts`, clause 1).
 * - **The price shown** is the curve's, the LMSR's (`prices`): between two level boundaries the price a trade meets is
 * the level's
 *   flat one, and the shown price is the same smooth curve the LMSR shows (section 5 of the spec).
 * - **It ends at its last level.** The book is cut at 99% and 1%. An order that would take the position past it is
 *   refused (`invalid_size`, clause 5) and nothing is written; a market never leaves the book, so the position past
 *   it has a value only so that the pool covers any claim (one unit a share, the price of a certain thing).
 *
 * This file does not import the LMSR's maths: a maker's maths is its own (`tests/unit/maker-imports.test.ts`).
 */

export const BOOK_TYPE = 'book';

/** Books by their stored text (or, with none, by `b`): a market is read for every page, its levels are parsed once. */
const KNOWN = new Map<string, Book>();
const KNOWN_MAX = 64;

function bookOf(state: MakerState): Book {
  const key = state.params ? `${state.b}|${state.params}` : `${state.b}`;
  const known = KNOWN.get(key);
  if (known) return known;
  let book: Book;
  try {
    book = state.params ? bookOfParams(state.params, state.b) : buildBook(state.b);
  } catch (err) {
    throw new EngineError('invalid_market', `the book of this market cannot be read: ${(err as Error).message}`);
  }
  if (KNOWN.size >= KNOWN_MAX) KNOWN.delete(KNOWN.keys().next().value!);
  KNOWN.set(key, book);
  return book;
}

/**
 * The book a stored text means: the levels of the opening (the first form), or, once the fade has written its own form
 * (`lib/book-fade-params.ts`), the levels that layer 0 posts now. Priced the same way: a level that faded is not in the
 * array, and the position and the cash do not change by it.
 */
function bookOfParams(params: string, b: number): Book {
  if (!isFadeForm(params)) return decodeBook(params, b);
  const layer = decodeFade(params, b).layers[0];
  return { b, up: layer.up, down: layer.down };
}

/** Whether the params are in the fade's form (`{"v":2,…`), which is how `encodeFade` begins. */
const isFadeForm = (params: string | null | undefined): params is string => params?.startsWith('{"v":2') === true;

/** The layers of a market that has more than one (a re-anchor added one), with every position set; else `null`. */
const LAYERED = new Map<string, readonly Layer[]>();
function layersOf(state: MakerState): Layer[] | null {
  if (!isFadeForm(state.params)) return null;
  const key = state.params;
  let decoded = LAYERED.get(key);
  if (!decoded) {
    try {
      decoded = decodeFade(key, state.b).layers;
    } catch (err) {
      throw new EngineError('invalid_market', `the book of this market cannot be read: ${(err as Error).message}`);
    }
    if (LAYERED.size >= KNOWN_MAX) LAYERED.delete(LAYERED.keys().next().value!);
    LAYERED.set(key, decoded);
  }
  if (decoded.length < 2) return null;
  const [yes, no] = sharesOf(state);
  return positionLayerZero(decoded, { yes, no });
}

/** The share counts of a state as integers: the maker's state keeps them as floats, exact below 2^53. */
function sharesOf(state: MakerState): [bigint, bigint] {
  const [yes, no] = state.q;
  if (!Number.isSafeInteger(yes) || !Number.isSafeInteger(no)) {
    throw new EngineError('invalid_market', 'a share count is not a whole number of micro-shares');
  }
  return [BigInt(yes), BigInt(no)];
}

/** The two outcomes' prices: the softmax of `q / b`, as the LMSR's curve gives them, so that both sum to 1 and none is 0. */
function curvePrices(state: MakerState): number[] {
  // With more than one layer (a re-anchor, #219 7.1) the price shown is the newest layer's: the one at the price of the day.
  const layers = layersOf(state);
  if (layers) {
    const yes = layerCurvePrice(layers[layers.length - 1]);
    return [yes, 1 - yes];
  }
  const x = state.q.map((q) => q / state.b);
  const max = Math.max(...x);
  const e = x.map((v) => Math.exp(v - max));
  const sum = e[0] + e[1];
  return e.map((v) => v / sum);
}

/**
 * What a taker meets from this state, best price first, in YES terms: `lib/matching.ts`'s `MakerLevel`. The levels the
 * book posts now, all layers merged by price, so a level that has faded is not there and depths at one price add.
 */
export function levelsOfState(
  state: MakerState,
  direction: Direction,
): { sizeMicro: bigint; priceNum: bigint; priceDen: bigint }[] {
  const [yes, no] = sharesOf(state);
  const layers =
    layersOf(state) ??
    positionLayerZero(decodeFade(state.params ?? encodeBook(buildBook(state.b)), state.b).layers, { yes, no });
  return offersOf(layers, direction).map(({ sizeMicro, priceNum, priceDen }) => ({ sizeMicro, priceNum, priceDen }));
}

export const book: MarketMaker = {
  type: BOOK_TYPE,
  ui: BOOK_UI,

  open(collateralMicro) {
    // `b` as for the LMSR (`b·ln 2` within the collateral), and the levels from it, once, as integers.
    const b = bForCollateral(collateralMicro);
    return { b, params: encodeBook(buildBook(b)) };
  },
  stateOf: (b, sharesMicro, params) => ({ b, q: sharesMicro.map(microToFloat), params: params ?? null }),

  prices: curvePrices,
  yesPrice: (state) => curvePrices(state)[0],
  quote(state, index, sharesMicro) {
    let costMicro = 0n;
    if (sharesMicro !== 0n) {
      try {
        const layers = layersOf(state);
        if (layers) {
          const [yes, no] = sharesOf(state);
          costMicro = quoteLayers(0n, layers, { yes, no }, index, sharesMicro).costMicro;
        } else {
          costMicro = orderCostMicro(bookOf(state), sharesOf(state), index, sharesMicro);
        }
      } catch (err) {
        if (!(err instanceof BeyondBookError)) throw err;
        throw new EngineError('invalid_size', 'the book has nothing more to sell that far: it ends at 99% and 1%', {
          sharesMicro: sharesMicro.toString(),
        });
      }
    }
    return {
      costMicro,
      priceBefore: curvePrices(state)[index],
      priceAfter: curvePrices(book.apply(state, index, sharesMicro))[index],
    };
  },
  apply(state, index, sharesMicro): MakerState {
    const q = state.q.slice();
    q[index] += microToFloat(sharesMicro);
    const layers = layersOf(state);
    if (!layers || sharesMicro === 0n) return { ...state, q };
    // With layers each one has a position of its own, kept with the levels: the order moved the ones it took from.
    const [yes, no] = sharesOf(state);
    const moved = quoteLayers(0n, layers, { yes, no }, index, sharesMicro).layers;
    const fade = decodeFade(state.params!, state.b);
    return { ...state, q, params: encodeFade({ ...fade, layers: moved }) };
  },

  levels(state, direction) {
    const [yes, no] = sharesOf(state);
    return levelsOf(bookOf(state), yes - no, direction);
  },

  valueMicro(state) {
    const layered = layersOf(state);
    if (layered) {
      // `K + Σ cash + q_yes − Σ max(d_i, 0)` (`lib/book-layers.ts`), with `K` the float `b·ln 2` as for one layer.
      const [yes, no] = sharesOf(state);
      const exact = poolExact(0n, layered, { yes, no });
      const whole = ratFloor(exact);
      return state.b * Math.log(2) + Number(whole) + Number(exact.n - whole * exact.d) / Number(exact.d);
    }
    const levels = bookOf(state);
    const [yes, no] = sharesOf(state);
    const d = yes - no;
    const low = yes < no ? yes : no;
    // Past the last level there is nothing to sell; a position there is priced at 1 a share so that the pool covers it.
    const end = d >= 0n ? reach(levels).up : reach(levels).down;
    const at = d >= 0n ? d : -d;
    const inside = at > end ? end : at;
    const v = bookValue(levels, d >= 0n ? [low + inside, low] : [low, low + inside]);
    const whole = v.whole + (at - inside);
    return state.b * Math.log(2) + Number(whole) + Number(v.num) / Number(v.den);
  },
  poolMicro: (state) => costToMicro(book.valueMicro(state)),
  maxLossMicro,
};
