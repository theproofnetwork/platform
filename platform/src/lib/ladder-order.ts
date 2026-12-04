import { reach, type Ladder, type Rung } from '@/lib/ladder';

/**
 * What an order costs against a ladder, rounded once per order (issue #219, `specs/market-maker.md` sections 3 and 4).
 * Pure integer arithmetic on the ladder's stored rungs: no float, no storage, no import of the LMSR.
 *
 * `lib/ladder.ts` prices an order through the rungs it takes and rounds each piece in the maker's favour, so an order
 * that takes the end of one rung and the start of the next rounds twice. Here the whole order is one exact rational
 * and is rounded once, up (`Math.ceil` as `lib/money.ts` does: a buy costs the next micro-unit, a sale pays the one
 * below), as the LMSR's maker rounds. That is what lets the platform's money check hold a ladder to the contract every
 * maker keeps (`server/makers/types.ts`): the pool is the value of the state plus at most one micro-unit for each
 * order, never less. The two agree to one micro-unit on every order (`tests/unit/ladder-order.test.ts`).
 *
 * ## The value of a state
 *
 * With the shares `q = (q_yes, q_no)` and `d = q_yes − q_no`, the LMSR's pool is `C(q) = b·ln 2 + min(q) + P(|d|)`,
 * where `P(x) = F(x) − F(0)` is the cash the maker has taken for `x` net shares with the pairs set aside (the pair
 * identity, `C(q + t·(1, 1)) = C(q) + t`). The ladder replaces `P` by its chord through the knots: whole rungs
 * are their stored cost, a part of a rung is that part of its cost. {@link ladderValue} is `min(q) + P(|d|)` as an exact
 * rational; the order's cost is the change of it, rounded up.
 */

/** A rational number `whole + num/den`, with `0 <= num < den`: the value of a state, exactly. */
export interface Exact {
  readonly whole: bigint;
  readonly num: bigint;
  readonly den: bigint;
}

/** The order asked for more than the ladder's last rung can give, or the state is already past it. */
export class BeyondLadderError extends RangeError {
  constructor(message = 'ladder: the order goes past the last rung') {
    super(message);
    this.name = 'BeyondLadderError';
  }
}

/** `⌈a / b⌉` for `b > 0` and any sign of `a`. */
function ceilDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a > 0n ? q + 1n : q;
}

/** The cash of `x ≥ 0` net shares on one side of the ladder: the chord through the knots, exactly. */
function chord(rungs: readonly Rung[], x: bigint): Exact {
  let whole = 0n;
  let start = 0n;
  for (const rung of rungs) {
    const end = start + rung.size;
    if (x >= end) {
      whole += rung.cost;
      start = end;
      continue;
    }
    const part = rung.cost * (x - start);
    return { whole: whole + part / rung.size, num: part % rung.size, den: rung.size };
  }
  if (x > start) throw new BeyondLadderError();
  return { whole, num: 0n, den: 1n };
}

/**
 * `min(q) + P(|d|)` for the share counts `q`, exactly: what the maker has taken in for the position, without the
 * collateral. Throws {@link BeyondLadderError} for a position the ladder cannot reach. A YES lead is priced by the up
 * rungs, a NO lead by the down rungs (the mirror image).
 */
export function ladderValue(ladder: Ladder, q: readonly [bigint, bigint]): Exact {
  const d = q[0] - q[1];
  const low = q[0] < q[1] ? q[0] : q[1];
  const cash = d >= 0n ? chord(ladder.up, d) : chord(ladder.down, -d);
  return { whole: cash.whole + low, num: cash.num, den: cash.den };
}

/** The value of a state rounded up: what the maker's account holds for the position, to the micro-unit. */
export function ladderValueMicro(ladder: Ladder, q: readonly [bigint, bigint]): bigint {
  const value = ladderValue(ladder, q);
  return value.whole + (value.num > 0n ? 1n : 0n);
}

/**
 * What `sharesMicro` more shares (negative: fewer) of outcome `index` (0 YES, 1 NO) cost at the share counts `q`, signed
 * as a maker's quote is (a sale's proceeds negative), rounded once, up. Throws {@link BeyondLadderError} when the
 * order takes the position past the last rung.
 */
export function orderCostMicro(
  ladder: Ladder,
  q: readonly [bigint, bigint],
  index: number,
  sharesMicro: bigint,
): bigint {
  if (index !== 0 && index !== 1) throw new RangeError(`ladder: outcome must be 0 (YES) or 1 (NO), got ${index}`);
  const after: [bigint, bigint] = [q[0], q[1]];
  after[index] += sharesMicro;
  const from = ladderValue(ladder, q);
  const to = ladderValue(ladder, after);
  // (to.whole + to.num/to.den) − (from.whole + from.num/from.den), the fraction rounded up once.
  return to.whole - from.whole + ceilDiv(to.num * from.den - from.num * to.den, to.den * from.den);
}

/** Whether an order of `sharesMicro` of outcome `index` at `q` is within the ladder's reach: it can be priced. */
export function withinReach(ladder: Ladder, q: readonly [bigint, bigint], index: number, sharesMicro: bigint): boolean {
  const { up, down } = reach(ladder);
  const d = q[0] - q[1] + (index === 0 ? sharesMicro : -sharesMicro);
  return d <= up && -d <= down;
}
