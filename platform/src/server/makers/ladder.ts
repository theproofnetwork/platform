import { bForCollateral, buildLadder, maxLossMicro, reach, type Ladder } from '@/lib/ladder';
import { BeyondLadderError, ladderValue, orderCostMicro } from '@/lib/ladder-order';
import { levelsOf } from '@/lib/ladder-levels';
import { decodeLadder, encodeLadder } from '@/lib/ladder-params';
import { LADDER_UI } from '@/lib/ladder-ui';
import { costToMicro, microToFloat } from '@/lib/money';
import { EngineError } from '../errors';
import type { MakerState, MarketMaker } from './types';

/**
 * The ladder, the platform's second market maker (issue #219, `specs/market-maker.md` sections 3, 4 and 9 step 7): the
 * LMSR cut into 1% rungs. A rung sells a stretch of shares at one price; the cash the maker holds is the LMSR's at every
 * rung boundary (a knot) and the chord of it in between, never less (the bridge lemma, `lib/ladder.ts`). So its loss is
 * at most `b·ln 2` and the creator's collateral `K = b·ln 2` covers it, as for the LMSR.
 *
 * - **The rungs are stored.** They are computed once, when the market opens (`open`), and kept as integers in
 *   `markets.maker_params` (`lib/ladder-params.ts`); every price after that is integer arithmetic on them
 *   (`lib/ladder-order.ts`), and no float is evaluated on the trade path but the price shown (the curve's, 5 of the
 *   spec). A state with no stored rungs (the conformance tests) is priced from the ladder built from `b`.
 * - **The pool.** `b·ln 2 + min(q) + P(|d|)`: the collateral, the pairs set aside (a pair is one unit, as for every
 *   maker) and the chord of the LMSR's cash for the net position `d = q_yes − q_no`. An order costs the change of it,
 *   rounded up once, so the pool is the value plus at most one micro-unit for each order (`types.ts`, clause 1).
 * - **The price shown** is the curve's, the LMSR's (`prices`): between two knots the price a trade meets is the rung's
 *   flat one, and the shown price is the same smooth curve the LMSR shows (section 5 of the spec).
 * - **It ends at its last rung.** The ladder is cut at 99% and 1%. An order that would take the position past it is
 *   refused (`invalid_size`, clause 5) and nothing is written; a market never leaves the ladder, so the position past
 *   it has a value only so that the pool covers any claim (one unit a share, the price of a certain thing).
 *
 * This file does not import the LMSR's maths: a maker's maths is its own (`tests/unit/maker-imports.test.ts`).
 */

export const LADDER_TYPE = 'ladder';

/** Ladders by their stored text (or, with none, by `b`): a market is read for every page, its rungs are parsed once. */
const KNOWN = new Map<string, Ladder>();
const KNOWN_MAX = 64;

function ladderOf(state: MakerState): Ladder {
  const key = state.params ? `${state.b}|${state.params}` : `${state.b}`;
  const known = KNOWN.get(key);
  if (known) return known;
  let ladder: Ladder;
  try {
    ladder = state.params ? decodeLadder(state.params, state.b) : buildLadder(state.b);
  } catch (err) {
    throw new EngineError('invalid_market', `the ladder of this market cannot be read: ${(err as Error).message}`);
  }
  if (KNOWN.size >= KNOWN_MAX) KNOWN.delete(KNOWN.keys().next().value!);
  KNOWN.set(key, ladder);
  return ladder;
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

export const ladder: MarketMaker = {
  type: LADDER_TYPE,
  ui: LADDER_UI,

  open(collateralMicro) {
    // `b` as for the LMSR (`b·ln 2` within the collateral), and the rungs from it, once, as integers.
    const b = bForCollateral(collateralMicro);
    return { b, params: encodeLadder(buildLadder(b)) };
  },
  stateOf: (b, sharesMicro, params) => ({ b, q: sharesMicro.map(microToFloat), params: params ?? null }),

  prices: curvePrices,
  yesPrice: (state) => curvePrices(state)[0],
  quote(state, index, sharesMicro) {
    let costMicro = 0n;
    if (sharesMicro !== 0n) {
      try {
        costMicro = orderCostMicro(ladderOf(state), sharesOf(state), index, sharesMicro);
      } catch (err) {
        if (!(err instanceof BeyondLadderError)) throw err;
        throw new EngineError('invalid_size', 'the ladder has nothing more to sell that far: it ends at 99% and 1%', {
          sharesMicro: sharesMicro.toString(),
        });
      }
    }
    return {
      costMicro,
      priceBefore: curvePrices(state)[index],
      priceAfter: curvePrices(ladder.apply(state, index, sharesMicro))[index],
    };
  },
  apply(state, index, sharesMicro): MakerState {
    const q = state.q.slice();
    q[index] += microToFloat(sharesMicro);
    return { ...state, q };
  },

  levels(state, direction) {
    const [yes, no] = sharesOf(state);
    return levelsOf(ladderOf(state), yes - no, direction);
  },

  valueMicro(state) {
    const rungs = ladderOf(state);
    const [yes, no] = sharesOf(state);
    const d = yes - no;
    const low = yes < no ? yes : no;
    // Past the last rung there is nothing to sell; a position there is priced at 1 a share so that the pool covers it.
    const end = d >= 0n ? reach(rungs).up : reach(rungs).down;
    const at = d >= 0n ? d : -d;
    const inside = at > end ? end : at;
    const v = ladderValue(rungs, d >= 0n ? [low + inside, low] : [low, low + inside]);
    const whole = v.whole + (at - inside);
    return state.b * Math.log(2) + Number(whole) + Number(v.num) / Number(v.den);
  },
  poolMicro: (state) => costToMicro(ladder.valueMicro(state)),
  maxLossMicro,
};
