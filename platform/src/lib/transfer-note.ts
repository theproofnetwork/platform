/**
 * A transfer's note (issue #70): a short line from the sender to the recipient,
 * untrusted. Pure and client-safe, so the form and the API agree on it.
 */

/** At most this many characters; the check on `transfers.note` says the same. */
export const TRANSFER_NOTE_MAX = 200;

/**
 * Control characters (line breaks and tabs among them) and Unicode's
 * bidirectional controls (ALM, LRM, RLM, LRE to RLO, LRI to PDI), which
 * reorder the text around them, as in `lib/names.ts`.
 */
const UNWANTED = /[\p{Cc}؜‎‏‪-‮⁦-⁩]/gu;

/**
 * A note as stored: on one line, without control or bidirectional characters,
 * each run of spaces made one, trimmed; `null` when nothing is left.
 */
export function cleanTransferNote(note: string | null | undefined): string | null {
  const clean = (note ?? '').replace(UNWANTED, ' ').replace(/\s+/g, ' ').trim();
  return clean === '' ? null : clean;
}
