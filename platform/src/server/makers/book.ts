import { levelsOf } from '@/lib/book-levels';
import { bForCollateral, buildBook, maxLossMicro, orderRoom, reach, yesPrices, type Book } from '@/lib/book';
import { BeyondBookError, bookValue, orderCostMicro } from '@/lib/book-order';
import { layerCurvePrice } from '@/lib/book-fade';
import { decodeFade, encodeFade, isFadeForm, positionLayerZero } from '@/lib/book-fade-params';
import { bestPrice, offersOf, poolExact, quoteLayers, ratFloor, type Layer } from '@/lib/book-layers';
import { decodeBook, encodeRecipe } from '@/lib/book-params';
import { BOOK_UI } from '@/lib/book-ui';
import { costToMicro, microToFloat } from '@/lib/money';
import { EngineError } from '../errors';
import type { MakerState, MarketMaker } from './types';

/**
 * The book, the platform's second market maker (issue #219, `specs/market-maker.md` sections 3, 4 and 9 step 7): the
 * LMSR cut into levels of 0.1%. A level sells a stretch of shares at one price; the cash the maker holds is the LMSR's at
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
 *   the level's flat one, and the shown price is the same smooth curve the LMSR shows (section 5 of the spec).
 * - **It ends at its last level.** The book is cut at 99% and 1%, and an order may walk all of it (a book stored with a
 *   cap of levels for one order, `maxLevels`, keeps it: `lib/book.ts`, `orderRoom`). An order past the end is refused
 *   (`invalid_size`, clause 5) and nothing is written; a market never leaves the book, so the position past it has a
 *   value only so that the pool covers any claim (one unit a share, the price of a certain thing). The refusal says
 *   which of the two stopped it and the largest order of that kind that still works (`limit`), which a quote carries
 *   too.
 *
 * This file does not import the LMSR's maths: a maker's maths is its own (`tests/unit/maker-imports.test.ts`).
 */

export const BOOK_TYPE = 'book';

/** Shares as the text of an error: whole shares and two decimals, rounded down, so that what it names is within reach. */
function sharesText(micro: bigint): string {
  return `${micro / 1_000_000n}.${((micro % 1_000_000n) / 10_000n).toString().padStart(2, '0')}`;
}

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
 * The book a stored text means: the recipe or the levels of the opening, or, once the fade has written its own form
 * (`lib/book-fade-params.ts`), the levels that layer 0 posts now. A level that faded is not in the array, and the
 * position and the cash do not change by it.
 */
function bookOfParams(params: string, b: number): Book {
  if (!isFadeForm(params)) return decodeBook(params, b);
  const layer = decodeFade(params, b).layers[0];
  return { b, up: layer.up, down: layer.down };
}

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

/** The net position `d = q_yes − q_no` of a state, as the book counts it. */
function dOf(state: MakerState): bigint {
  const [yes, no] = sharesOf(state);
  return yes - no;
}

/**
 * The refusal of an order that goes past what the book gives from here (clause 5: `invalid_size`, nothing written): it
 * names why, the largest order of that kind that works and the price it ends at, in the message and in `details`.
 */
/** How much an order of this kind may take from here, and what stops it: the end of the book or a legacy cap. */
function roomOf(state: MakerState, index: number, direction: 'buy' | 'sell'): { room: bigint; by: 'end' | 'cap' } {
  const layers = layersOf(state);
  if (!layers) return orderRoom(bookOf(state), dOf(state), index, direction);
  // Buying YES or selling NO moves the position up.
  const up = (index === 0) === (direction === 'buy');
  return { room: offersOf(layers, up ? 'up' : 'down').reduce((sum, o) => sum + o.sizeMicro, 0n), by: 'end' };
}

function refusal(state: MakerState, index: number, sharesMicro: bigint, by: 'end' | 'cap'): EngineError {
  const end = book.limit!(state, index, sharesMicro > 0n ? 'buy' : 'sell');
  const side = index === 0 ? 'YES' : 'NO';
  const verb = sharesMicro > 0n ? 'bought' : 'sold';
  const room = end.sharesMicro < 0n ? -end.sharesMicro : end.sharesMicro;
  const price = `${(end.priceAfter * 100).toFixed(1)}%`;
  const why =
    by === 'cap'
      ? `one order takes a piece of at most ${bookOf(state).maxLevels} price levels`
      : 'the book ends at 99% and 1%';
  return new EngineError(
    'invalid_size',
    room === 0n
      ? `${why}: no more ${side} can be ${verb} from here (its price is ${price})`
      : `${why}: from here at most ${sharesText(room)} shares of ${side} can be ${verb} in one order, which takes its price to ${price}`,
    { sharesMicro: sharesMicro.toString(), maxSharesMicro: end.sharesMicro.toString(), priceAfter: end.priceAfter },
  );
}

export const book: MarketMaker = {
  type: BOOK_TYPE,
  ui: BOOK_UI,

  open(collateralMicro) {
    // `b` as for the LMSR (`b·ln 2` within the collateral), and the levels from it, once, as integers.
    const b = bForCollateral(collateralMicro);
    return { b, params: encodeRecipe() };
  },
  stateOf: (b, sharesMicro, params) => ({ b, q: sharesMicro.map(microToFloat), params: params ?? null }),

  prices: curvePrices,
  yesPrice: (state) => curvePrices(state)[0],
  quote(state, index, sharesMicro) {
    let costMicro = 0n;
    if (sharesMicro !== 0n) {
      const direction = sharesMicro > 0n ? 'buy' : 'sell';
      const room = roomOf(state, index, direction);
      if ((sharesMicro < 0n ? -sharesMicro : sharesMicro) > room.room)
        throw refusal(state, index, sharesMicro, room.by);
      try {
        const layers = layersOf(state);
        if (layers) {
          const [yes, no] = sharesOf(state);
          costMicro = quoteLayers(0n, layers, { yes, no }, index, sharesMicro).costMicro;
        } else {
          costMicro = orderCostMicro(bookOf(state), sharesOf(state), index, sharesMicro);
        }
      } catch (err) {
        // Only a state that is already past the last level gets here: the room is 0 and was refused above.
        if (!(err instanceof BeyondBookError)) throw err;
        throw refusal(state, index, sharesMicro, 'end');
      }
    }
    return {
      costMicro,
      priceBefore: curvePrices(state)[index],
      priceAfter: curvePrices(book.apply(state, index, sharesMicro))[index],
    };
  },
  limit(state, index, direction) {
    const { room } = roomOf(state, index, direction);
    const sharesMicro = direction === 'buy' ? room : -room;
    return { sharesMicro, priceAfter: curvePrices(book.apply(state, index, sharesMicro))[index] };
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
    const layers = layersOf(state);
    if (!layers) {
      const all = levelsOf(bookOf(state), dOf(state), direction);
      if (bookOf(state).maxLevels === undefined) return all;
      // A book stored with a cap of levels for one order (#219 review): matching takes no level past what its pricing
      // takes (`roomOf`), so an order meets resting orders beyond the cap instead of being refused by the price.
      let left = roomOf(state, 0, direction === 'up' ? 'buy' : 'sell').room;
      const cut: typeof all = [];
      for (const level of all) {
        if (left <= 0n) break;
        const size = level.sizeMicro < left ? level.sizeMicro : left;
        cut.push({ ...level, sizeMicro: size });
        left -= size;
      }
      return cut;
    }
    return offersOf(layers, direction).map(({ sizeMicro, priceNum, priceDen }) => ({ sizeMicro, priceNum, priceDen }));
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

  // What it bids and asks at its position (the levels either side of it), for the reference price (`lib/reference-price.ts`).
  // Its depth is its `b`: every level is there until a fade withdraws one.
  standing(state) {
    // With layers (a re-anchor or a consolidation, #219 7.1) what it offers is the layers' merged offers: layer 0 alone
    // may be old levels or frozen inventory that offers nothing.
    const layers = layersOf(state);
    if (layers) return { bid: bestPrice(layers, 'down'), ask: bestPrice(layers, 'up'), depth: state.b };
    const [yes, no] = sharesOf(state);
    return { ...yesPrices(bookOf(state), yes - no), depth: state.b };
  },
};
