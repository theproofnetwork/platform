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
 * A verifier's name may also not look like the platform's own mark (#78's review): other
 * tick-like signs (√ ⍻ ⓥ 🆗). Nor may it say "official" or the platform's names (`VERIFIER_WORDS`). The tick and "official" are
 * the platform's to give (`verifiers.official`).
 */
const TICK_LOOKALIKES = /[\u221A\u237B\u24E5\u{1F197}]/u;

/**
 * Letters from other scripts that read as a Latin letter: Cyrillic, Greek, small capitals and a few
 * more, after lower-casing. A hand-picked subset of the Unicode confusables table (UTS #39), covering
 * a–z, so a name can't spell a refused word in look-alikes (#78's review).
 */
const CONFUSABLES: Record<string, string> = Object.fromEntries(
  Object.entries({
    a: 'аɑαᴀ',
    b: 'ьвʙ',
    c: 'сϲᴄ',
    d: 'ԁᴅ',
    e: 'еεҽᴇ',
    f: 'ғϝꜰ',
    g: 'ɡɢԍ',
    h: 'һнʜ',
    i: 'іιɪıӏ',
    j: 'јᴊ',
    k: 'кκᴋ',
    l: 'ʟ',
    m: 'мᴍ',
    n: 'пηɴ',
    o: 'оοσᴏօ',
    p: 'рρᴘ',
    q: 'ԛ',
    r: 'гʀᴦ',
    s: 'ѕꜱ',
    t: 'тτᴛ',
    u: 'υսᴜ',
    v: 'νѵᴠ',
    w: 'ԝѡωᴡ',
    x: 'хχ×',
    y: 'уγʏ',
    z: 'ᴢ',
  }).flatMap(([latin, alikes]) => [...alikes].map((c) => [c, latin])),
);

/** Digits that pass for letters. */
const DIGIT_LETTERS: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b' };

/**
 * One upright stroke: i, l, 1, |, Cyrillic ӏ and ǀ (and I, ʟ, ɪ, ι, … once read as Latin) look alike in many fonts, so
 * they all read as one letter, `i` (#78's review: "officiaI", "officia1", "officia|" passed).
 */
const ONE_STROKE = /[il1|ǀӏ]/gu;

/**
 * A name as it reads, as words, for matching look-alikes (#78's review): compatibility forms folded
 * (fullwidth letters, ligatures), invisible and combining characters dropped, in lower case, letters
 * from other scripts and digits that pass for Latin letters read as them, every one-stroke sign as
 * `i` (`ONE_STROKE`, so `l` reads as `i` too), split into words at everything else. Never stored or
 * shown; compare it only with words read the same way.
 */
export function readAs(name: string): string[] {
  return name
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .toLowerCase()
    .replace(/./gu, (c) => CONFUSABLES[c] ?? DIGIT_LETTERS[c] ?? c)
    .replace(ONE_STROKE, 'i')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * Words a verifier's name may not hold, after `readAs`. Whole words only, so "Badminton" or
 * "Unverified" pass, but a word split by separators ("qed-market", "off.icial") counts as one.
 */
const VERIFIER_WORDS = new Set(
  ['official', 'qedmarket', 'proofexchange', 'proofxchange'].map((w) => readAs(w).join('')),
);
const LONGEST_WORD = Math.max(...[...VERIFIER_WORDS].map((w) => w.length));

/** Whether some run of consecutive words in `words` spells one of `VERIFIER_WORDS`. */
function spellsVerifierWord(words: string[]): boolean {
  for (let i = 0; i < words.length; i++) {
    let run = '';
    for (let j = i; j < words.length && run.length < LONGEST_WORD; j++) {
      run += words[j];
      if (VERIFIER_WORDS.has(run)) return true;
    }
  }
  return false;
}

/** Why a verifier's name is refused, or null. */
export function verifierNameProblem(name: string): string | null {
  if (hasCheckMark(name) || TICK_LOOKALIKES.test(name) || spellsVerifierWord(readAs(name)))
    return 'a name without check marks, “official” or the platform’s name: whether a verifier is official is the platform’s to say';
  return null;
}

/**
 * Slugs that would pass for the platform's own verifiers (#95's review): only an admin registers
 * them. `lean`, `official` and `admin`, and anything starting `lean-v<digit>` (`lean-v2`), `qed` or
 * `proofexchange`.
 */
export function isReservedVerifierSlug(slug: string): boolean {
  return ['lean', 'official', 'admin'].includes(slug) || /^(?:lean-v[0-9]|qed|proofexchange)/.test(slug);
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

/**
 * The handle of the platform's own account (#78), shown with the official tick. The tick comes from the account's
 * `is_platform` flag, never from the handle; the handle is only kept from everyone else (`handleFrom`).
 */
export const PLATFORM_HANDLE = 'qedmarket';
