/**
 * How small and how often a transfer may be (review of #97): without them one
 * sender could flood a recipient's portfolio with transfers of 1 micro-unit,
 * each with a note. Pure and client-safe, so the form and the API agree.
 */

/** The smallest transfer: `0.01 \$`. */
export const TRANSFER_MIN_MICRO = 10_000n;

/** At most this many transfers from one sender to one recipient in any 24 hours. */
export const TRANSFERS_PER_RECIPIENT_PER_DAY = 20;
