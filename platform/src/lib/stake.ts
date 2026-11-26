import { qed, UNIT } from './format';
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

/** The smallest stake in the trade box: it shows credits to the cent, so less would read "Stake 0.00 credits". */
export const MIN_STAKE_MICRO = MICRO_PER_UNIT / 100n;

/** What is wrong with a stake typed into the trade box, in words; `null` when it can be quoted (issue #48). */
export function stakeProblem(stake: string): string | null {
  const parsed = parseAmount(stake);
  if ('problem' in parsed) return parsed.problem;
  if (parsed.micro < MIN_STAKE_MICRO) return `The smallest stake is ${qed(MIN_STAKE_MICRO)} ${UNIT}.`;
  return null;
}
