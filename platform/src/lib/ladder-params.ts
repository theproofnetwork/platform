import type { Ladder, Rung } from '@/lib/ladder';

/**
 * A ladder as text, for `markets.maker_params` (issue #219): the rungs are computed once, when a market opens, and
 * stored as integers (`specs/market-maker.md` section 4, rule 2), so that a market is priced from what was stored and
 * never from floats computed again, which a change of runtime or of `lib/ladder.ts` could move by a micro-unit. Pure
 * and client-safe.
 *
 * The form is JSON with decimal strings (a rung's size and cost are `bigint`): `{"v":1,"up":[["5771550","2914635"],…],"down":[…]}`.
 * `b` is not in it: it is `markets.b`, which the ladder never changes (AGENTS.md invariant 4).
 */

const VERSION = 1;
/** More than any ladder this platform builds (98 rungs): a stored text beyond it is not one of ours. */
const MAX_RUNGS = 1_000;

/** The stored form of a ladder's rungs. */
export function encodeLadder(ladder: Ladder): string {
  const side = (rungs: readonly Rung[]) => rungs.map((r) => [r.size.toString(), r.cost.toString()]);
  return JSON.stringify({ v: VERSION, up: side(ladder.up), down: side(ladder.down) });
}

const DIGITS = /^\d{1,18}$/;

function decodeSide(value: unknown, where: string): Rung[] {
  if (!Array.isArray(value) || value.length > MAX_RUNGS)
    throw new RangeError(`ladder: ${where} is not a list of rungs`);
  return value.map((entry, i) => {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      !DIGITS.test(String(entry[0])) ||
      !DIGITS.test(String(entry[1]))
    ) {
      throw new RangeError(`ladder: ${where} rung ${i} is not a size and a cost`);
    }
    const size = BigInt(entry[0]);
    const cost = BigInt(entry[1]);
    // A rung sells at least one micro-share, for at most 1 a share (a probability): the same rule `buildLadder` keeps.
    if (size < 1n || cost > size)
      throw new RangeError(`ladder: ${where} rung ${i} has a size of ${size} and a cost of ${cost}`);
    return { size, cost };
  });
}

/** The ladder stored in `text`, for a market of size `b`. Throws a `RangeError` for anything that is not what {@link encodeLadder} writes. */
export function decodeLadder(text: string, b: number): Ladder {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RangeError('ladder: the stored rungs are not JSON');
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { v?: unknown }).v !== VERSION) {
    throw new RangeError('ladder: the stored rungs are of a version this server does not know');
  }
  const { up, down } = parsed as { up?: unknown; down?: unknown };
  return { b, up: decodeSide(up, 'up'), down: decodeSide(down, 'down') };
}
