import { money } from './format';
import { MICRO_PER_UNIT, parseAmount } from './money';

/**
 * A comment author's stake, coarsened for display: rounded **down** to
 * `STAKE_DIGITS` significant figures of micro-shares (254.312877 → 250,
 * 8.734 → 8.7, 0.0438 → 0.043). Never zero for a positive holding, never more
 * than is held.
 *
 * Why: the tape is anonymous, but it publishes every fill's exact size. An
 * exact stake next to a comment's handle could be matched against the tape,
 * which would tie those fills to that handle. Two figures say how much
 * someone holds, which is what a reader weighs a comment by, and leave too
 * little to match on.
 */
export const STAKE_DIGITS = 2;

export function coarseStakeMicro(sharesMicro: bigint): bigint {
  if (sharesMicro <= 0n) return 0n;
  const digits = sharesMicro.toString().length;
  if (digits <= STAKE_DIGITS) return sharesMicro;
  const unit = 10n ** BigInt(digits - STAKE_DIGITS);
  return (sharesMicro / unit) * unit;
}

/**
 * An amount, possibly negative, to `STAKE_DIGITS` significant figures, to the **nearest** (#349): for net worth and
 * earnings on the ranking. Rounded down, 9,999.99 read 9,900, so every trade's micro-unit of rounding in the market
 * maker's favour looked like a loss of 100. Still too coarse to match against the tape.
 */
export function coarseNearestMicro(v: bigint): bigint {
  const abs = v < 0n ? -v : v;
  const digits = abs.toString().length;
  if (digits <= STAKE_DIGITS) return v;
  const unit = 10n ** BigInt(digits - STAKE_DIGITS);
  const rounded = ((abs + unit / 2n) / unit) * unit;
  return v < 0n ? -rounded : rounded;
}

/** The smallest stake in the trade box: it shows money to the cent, so less would read "Stake 0.00 $𝕚". */
export const MIN_STAKE_MICRO = MICRO_PER_UNIT / 100n;

/** What is wrong with a stake typed into the trade box, in words; `null` when it can be quoted (issue #48). */
export function stakeProblem(stake: string): string | null {
  const parsed = parseAmount(stake);
  if ('problem' in parsed) return parsed.problem;
  if (parsed.micro < MIN_STAKE_MICRO) return `The smallest stake is ${money(MIN_STAKE_MICRO)}.`;
  return null;
}

/**
 * What the trade box's stake field keeps of what is typed or pasted: digits and
 * one decimal point, nothing else ("1,2a.5.0" -> "12.50"). Anything else could
 * only be refused later.
 */
export function stakeInput(raw: string): string {
  const kept = raw.replace(/[^0-9.]/g, '');
  const dot = kept.indexOf('.');
  return dot === -1 ? kept : kept.slice(0, dot + 1) + kept.slice(dot + 1).replace(/\./g, '');
}
