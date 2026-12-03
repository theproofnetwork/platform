/**
 * Micro-unit conversion and rounding. One place, on purpose.
 *
 * Invariant §1.6: money is an integer number of micro-units, in a `BIGINT`
 * column and a `bigint` in TypeScript. Never a float, never a `numeric` read
 * into a JS number.
 *
 * The LMSR cost is irrational by construction, so exactness inside the maths
 * is unavailable. The maths happens in `number` (see `lib/lmsr.ts`) and is
 * rounded **exactly once**, here, on its way to the database. If you find
 * yourself rounding somewhere else, that is a second place money can be
 * created or destroyed.
 */

/** One unit of the currency (`\$1`, `lib/format.ts`) = 1,000,000 micro-units. */
export const MICRO_PER_UNIT = 1_000_000n;

/** Same constant, as a `number`, for the float side of the boundary. */
export const MICRO_PER_UNIT_NUMBER = 1_000_000;

function assertFinite(x: number, what: string): void {
  if (!Number.isFinite(x)) {
    throw new RangeError(`money: ${what} must be finite, got ${x}`);
  }
  if (Math.abs(x) > Number.MAX_SAFE_INTEGER) {
    // Past 2^53 a double no longer represents every integer, so the bigint we
    // would produce is a guess. Refuse rather than quietly lose units.
    throw new RangeError(`money: ${what} exceeds safe integer range: ${x}`);
  }
}

/**
 * Round a cost that the maths produced in (fractional) micro-units to an
 * integer number of micro-units, **always in the house's favour**.
 *
 * `Math.ceil` does this for both directions at once, which is why it is used
 * rather than a nearest-rounding rule:
 *
 * - a buy costs a positive amount, and ceiling charges the trader the extra
 *   fraction of a micro-unit;
 * - a sell produces a negative cost (proceeds), and ceiling pays the trader
 *   the smaller amount.
 *
 * The consequence is worth stating: the sub-micro-unit remainder always
 * accrues to the venue, so an integer round trip can never profit, and the
 * subsidy bound `b * ln(n)` holds in integers and not merely in the reals.
 */
export function costToMicro(costInMicro: number): bigint {
  assertFinite(costInMicro, 'cost');
  return BigInt(Math.ceil(costInMicro));
}

/**
 * Round a share quantity that the maths produced in (fractional) micro-shares
 * to an integer. Shares are not money, so this is nearest-rounding, half away
 * from zero.
 */
export function sharesToMicro(sharesInMicro: number): bigint {
  assertFinite(sharesInMicro, 'shares');
  const rounded = sharesInMicro < 0 ? -Math.round(-sharesInMicro) : Math.round(sharesInMicro);
  return BigInt(rounded);
}

/** Whole units -> micro-units. `1.5` -> `1500000n`. */
export function unitsToMicro(units: number): bigint {
  assertFinite(units * MICRO_PER_UNIT_NUMBER, 'units');
  const scaled = units * MICRO_PER_UNIT_NUMBER;
  const rounded = scaled < 0 ? -Math.round(-scaled) : Math.round(scaled);
  return BigInt(rounded);
}

/**
 * Micro-units -> a `number` of whole units.
 *
 * **Display and arithmetic-free contexts only.** The result is a float; never
 * feed it back into a balance, a ledger entry or a comparison that decides
 * whether a trade is affordable.
 */
export function microToUnits(micro: bigint): number {
  return Number(micro) / MICRO_PER_UNIT_NUMBER;
}

/**
 * Micro-units -> a `number`, for handing to `lib/lmsr.ts`.
 *
 * Exact for every balance and share count this venue will ever hold
 * (|micro| < 2^53 is about 9 billion units), and it throws rather than lie if
 * that ever stops being true.
 */
export function microToFloat(micro: bigint): number {
  if (micro > BigInt(Number.MAX_SAFE_INTEGER) || micro < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`money: ${micro} micro-units exceeds safe integer range`);
  }
  return Number(micro);
}

/** Fixed-point decimal string, for humans and for logs. `1500000n` -> `"1.50"`. */
export function formatMicro(micro: bigint, decimals = 2): string {
  if (decimals < 0 || decimals > 6) {
    throw new RangeError(`money: decimals must be 0..6, got ${decimals}`);
  }
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const whole = abs / MICRO_PER_UNIT;
  const frac = abs % MICRO_PER_UNIT;
  const sign = negative ? '-' : '';
  if (decimals === 0) return `${sign}${whole}`;
  const fracStr = frac.toString().padStart(6, '0').slice(0, decimals);
  return `${sign}${whole}.${fracStr}`;
}

/** An amount a person typed, read: its micro-units, or what is wrong with it in words. */
export type ParsedAmount = { micro: bigint } | { problem: string };

/**
 * A decimal amount a person typed ("12", "0.5", "1,000.25") -> micro-units,
 * exactly, with no float in between. The decimal mark is a dot. A comma is
 * read only as a thousands separator in groups of three ("1,000", "12,500.5"):
 * anything else with a comma ("1,5", "1.000,50") is refused rather than read as
 * a different number than the person meant (issue #48, LU-07).
 */
export function parseAmount(input: string): ParsedAmount {
  const s = input.trim().replace(/[_\s]/g, '');
  if (s === '') return { problem: 'Enter an amount.' };
  if (/^[-−–]/.test(s)) return { problem: "An amount can't be negative." };
  if (s.includes(',')) {
    if (!/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(s)) return { problem: 'Use a dot for decimals, e.g. 1.5.' };
  }
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s.replaceAll(',', ''));
  if (!m || (m[1] === '' && (m[2] ?? '') === '')) return { problem: 'Enter a number, e.g. 25 or 2.5.' };
  if ((m[2] ?? '').length > 6) return { problem: 'At most 6 decimals.' };
  const whole = BigInt(m[1] || '0');
  const frac = BigInt((m[2] ?? '').padEnd(6, '0') || '0');
  return { micro: whole * MICRO_PER_UNIT + frac };
}

/** {@link parseAmount}'s micro-units, or `null` for anything it refuses. */
export function parseUnits(input: string): bigint | null {
  const parsed = parseAmount(input);
  return 'micro' in parsed ? parsed.micro : null;
}
