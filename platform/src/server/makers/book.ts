import { levelsOf } from '@/lib/book-levels';
import { bForCollateral, buildBook, maxLossMicro, orderRoom, reach, yesPrices, type Book } from '@/lib/book';
import { BeyondBookError, bookValue, orderCostMicro } from '@/lib/book-order';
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
 * - **It ends at its last level, and an order takes a limited number of levels.** The book is cut at 99% and 1%, and
 *   an order may take a piece of at most `maxLevels` levels (250 by default: 25 points of price), so that the cost of
 *   an order is a read of that many levels and no more (`lib/book.ts`, `orderRoom`). An order past either is refused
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
    book = state.params ? decodeBook(state.params, state.b) : buildBook(state.b);
  } catch (err) {
    throw new EngineError('invalid_market', `the book of this market cannot be read: ${(err as Error).message}`);
  }
  if (KNOWN.size >= KNOWN_MAX) KNOWN.delete(KNOWN.keys().next().value!);
  KNOWN.set(key, book);
  return book;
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
      const room = orderRoom(bookOf(state), dOf(state), index, direction);
      if ((sharesMicro < 0n ? -sharesMicro : sharesMicro) > room.room)
        throw refusal(state, index, sharesMicro, room.by);
      try {
        costMicro = orderCostMicro(bookOf(state), sharesOf(state), index, sharesMicro);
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
    const { room } = orderRoom(bookOf(state), dOf(state), index, direction);
    const sharesMicro = direction === 'buy' ? room : -room;
    return { sharesMicro, priceAfter: curvePrices(book.apply(state, index, sharesMicro))[index] };
  },
  apply(state, index, sharesMicro): MakerState {
    const q = state.q.slice();
    q[index] += microToFloat(sharesMicro);
    return { ...state, q };
  },

  levels: (state, direction) => levelsOf(bookOf(state), dOf(state), direction),

  valueMicro(state) {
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
    const [yes, no] = sharesOf(state);
    return { ...yesPrices(bookOf(state), yes - no), depth: state.b };
  },
};
