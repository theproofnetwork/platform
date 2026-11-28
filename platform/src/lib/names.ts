/**
 * Unicode's bidirectional controls (ALM, LRM, RLM, LRE to RLO, LRI to PDI): they
 * reorder the text around them, so a name holding one can show as something it
 * isn't, as `kurt` did as "truk@ admin" in the review of #24.
 */
const BIDI_CONTROLS = /[؜‎‏‪-‮⁦-⁩]/g;

/**
 * Check marks (✓ ✔ ☑ ✅ 🗸 🗹): the tick beside a verifier is the platform's word that
 * it is official (issue #77), so no name may draw one of its own, neither a
 * verifier's nor a person's.
 */
export const CHECK_MARKS = /[\u2713\u2714\u2611\u2705\u{1F5F8}\u{1F5F9}]/gu;

/** Whether a name holds a check mark (`CHECK_MARKS`). */
export function hasCheckMark(name: string): boolean {
  return new RegExp(CHECK_MARKS.source, 'u').test(name);
}

/** What to say when a name is refused for one. */
export const CHECK_MARK_PROBLEM = 'a name without check marks (✓ ✔ ☑ ✅): the tick is the platform’s';

/**
 * A display name as stored: without bidirectional controls or check marks, trimmed. Pure and
 * client-safe. Where a name can be refused (`setDisplayName`), a check mark is refused instead.
 */
export function cleanDisplayName(name: string): string {
  return name
    .replace(BIDI_CONTROLS, '')
    .replace(CHECK_MARKS, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
