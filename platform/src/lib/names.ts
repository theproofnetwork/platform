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

/**
 * A verifier's name may also not look like the platform's own mark or word (#78's review): other
 * tick-like signs (√ ⍻ ⓥ 🆗), "official", or the platform's names. The tick and "official" are
 * the platform's to give (`verifiers.official`).
 */
const VERIFIER_LOOKALIKES = /[\u221A\u237B\u24E5\u{1F197}]|official|qed\s*market|proof\s*exchange/iu;

/**
 * A name as it reads, for matching look-alikes (#78's review): compatibility forms folded (fullwidth
 * letters, ligatures), invisible and combining characters dropped, digits that pass for letters read as
 * them, and everything that separates words removed, in lower case. Never stored or shown.
 */
export function readAs(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .toLowerCase()
    .replace(/[0134578]/g, (d) => ({ '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b' })[d]!)
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/** Words a verifier's name may not read as, after `readAs`. */
const VERIFIER_WORDS = /official|verified|admin|qedmarket|proofexchange|proofxchange/;

/** Why a verifier's name is refused, or null. */
export function verifierNameProblem(name: string): string | null {
  if (hasCheckMark(name) || VERIFIER_LOOKALIKES.test(name) || VERIFIER_WORDS.test(readAs(name)))
    return 'a name without check marks, “official” or the platform’s name: whether a verifier is official is the platform’s to say';
  return null;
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
