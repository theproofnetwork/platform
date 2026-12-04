import { institutionPath } from './institutions';

/**
 * The small grey mark beside an institution's name. Pure and client-safe.
 *
 * The monogram is made from the name alone: no third-party mark, no request to another site. It is also what shows
 * whenever there is no logo. A real logo can fill the same slot later, as data: {@link markFor} returns
 * `{ kind: 'image', src }` for a name in the set of names that have one. Nothing passes such a set yet, so every name
 * shows its monogram. The component is `components/InstitutionMark.tsx`.
 */

/** What the slot shows for one institution. */
export type InstitutionMarkContent =
  | { kind: 'monogram'; text: string }
  /** The logo from our own cache: a path on this site, never another host. */
  | { kind: 'image'; src: string };

/**
 * Words that carry no initial: articles, conjunctions and prepositions of English, German and French. Compared
 * lower-case and without accents (`fold`), so "für" is "fur" and "À" is "a". "mit" is not here: it is an acronym too.
 */
const SMALL_WORDS: ReadonlySet<string> = new Set([
  // English
  'a',
  'an',
  'and',
  'at',
  'for',
  'in',
  'of',
  'on',
  'the',
  'to',
  // German
  'am',
  'auf',
  'bei',
  'das',
  'dem',
  'den',
  'der',
  'des',
  'die',
  'fuer',
  'fur',
  'im',
  'und',
  'vom',
  'von',
  'zu',
  'zum',
  'zur',
  // French
  'au',
  'aux',
  'de',
  'du',
  'en',
  'et',
  'la',
  'le',
  'les',
  'pour',
  'sur',
]);

/** "University" in the three languages: no initial of its own, unless it is all that is left of the name. */
const GENERIC_WORDS: ReadonlySet<string> = new Set(['university', 'universitat', 'universitaet', 'universite']);

/** An all-caps word of 2 to 4 letters is its own monogram, kept to this many letters. */
const ACRONYM_MIN = 2;
const ACRONYM_MAX = 4;
const ACRONYM_SHOWN = 3;

/** What the slot shows for an empty name. */
const EMPTY_NAME_MARK = '•';

const APOSTROPHES = new Set(["'", '’', '‘', 'ʼ', '`', '´']);

/** A word as it stands in the name: its letters (each with its accents). */
interface Word {
  text: string;
  /** The word is a lone letter next to an apostrophe: the "l'" of "l'École", the "s" of "Women's". */
  clitic: boolean;
}

/** Lower-case and without accents, to decide whether a word is small or generic. Never used for the letter shown. */
function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ß/g, 'ss');
}

/** How many letters a word has, its accents not counted. */
function letterCount(s: string): number {
  return Array.from(s.normalize('NFD')).filter((c) => !/\p{M}/u.test(c)).length;
}

/** The words of a name in order: runs of letters (any script) with their accents. Lazy: a very long name costs only what is read. */
function* wordsOf(name: string): Generator<Word> {
  for (const m of name.normalize('NFC').matchAll(/\p{L}[\p{L}\p{M}]*/gu)) {
    const before = m.input[m.index - 1];
    const after = m.input[m.index + m[0].length];
    const clitic = letterCount(m[0]) === 1 && (APOSTROPHES.has(before) || APOSTROPHES.has(after));
    yield { text: m[0], clitic };
  }
}

/** A word's first letter in upper case, with the accents it has ("École" gives "É"); one letter, whatever the script. */
function initial(word: string): string {
  const [first, ...rest] = Array.from(word);
  let marks = 0;
  while (marks < rest.length && /\p{M}/u.test(rest[marks])) marks++;
  // "ß".toUpperCase() is "SS": a monogram letter is one letter.
  return Array.from(first.toUpperCase())[0] + rest.slice(0, marks).join('');
}

/** An all-caps word of 2 to 4 letters, such as ETH, MIT or EPFL. Scripts without case (Han, Arabic) are never one. */
function isAcronym(word: string): boolean {
  const n = letterCount(word);
  return n >= ACRONYM_MIN && n <= ACRONYM_MAX && word === word.toUpperCase() && word !== word.toLowerCase();
}

/**
 * The letters for a name, up to three, always at least one (never "?").
 *
 * The rule, in order:
 * 1. The words are the runs of letters, so a hyphen, a comma or a digit divides them. A lone letter next to an
 *    apostrophe ("l'", "d'", the "s" of "'s") is not a word.
 * 2. Small words (`of`, `the`, `and`, `for`, `de`, `der`, `die`, `und`, `für` and their kind) are skipped, and
 *    "University", "Universität" and "Université" are skipped when another word is left.
 * 3. One word left that is all capitals, 2 to 4 letters (MIT, ETH, EPFL): the word itself, kept to three letters
 *    ("MIT", "ETH", "EPF").
 * 4. Otherwise the first letters of the first two words: "ETH Zurich" gives "EZ", "University of Oxford" gives
 *    "O" (one word left: one letter), "Technische Universität München" gives "TM".
 * 5. If nothing is left (the name is only small words), the first word of the name stands in; a name with no letter at
 *    all gives its first digit ("42" gives "4"), and "•" when it has none (an empty name, or only punctuation).
 *
 * Accents decide nothing: only the choice of words ignores them ("Für" is small, "É" is not different from "E"),
 * and the letter shown keeps its own ("École" gives "É"). Upper-case, one code point per letter (`Array.from`).
 */
export function monogram(name: string): string {
  const kept: Word[] = [];
  let firstGeneric: Word | null = null;
  let firstWord: Word | null = null;
  for (const word of wordsOf(name)) {
    if (word.clitic) continue;
    firstWord ??= word;
    const f = fold(word.text);
    if (SMALL_WORDS.has(f)) continue;
    if (GENERIC_WORDS.has(f)) {
      firstGeneric ??= word;
    } else {
      kept.push(word);
      // Only the first two decide, but a lone one may be an acronym: read on only while there is no second.
      if (kept.length === 2) break;
    }
  }
  // Nothing but "University", or only small words: the name's own first word stands in ("AU" is an acronym, not "A").
  const words = kept.length > 0 ? kept : [firstGeneric ?? firstWord].filter((w): w is Word => w !== null);
  if (words.length === 1 && isAcronym(words[0].text)) return Array.from(words[0].text).slice(0, ACRONYM_SHOWN).join('');
  if (words.length > 0) return words.map((w) => initial(w.text)).join('');
  return firstCharacter(name);
}

/** For a name without a word: its first digit, else "•" (never "?": a name of punctuation has nothing to abbreviate). */
function firstCharacter(name: string): string {
  const c = Array.from(name).find((ch) => /[\p{L}\p{N}]/u.test(ch));
  return c === undefined ? EMPTY_NAME_MARK : Array.from(c.toUpperCase())[0];
}

/**
 * Where a logo would be served from: a path on this site, `/institutions/<name>/logo`, never another host, so that a
 * visitor's browser never asks a third party for it. That route does not exist yet; this fixes the address.
 */
export function institutionLogoPath(name: string): string {
  return `${institutionPath(name)}/logo`;
}

/**
 * What the slot beside `name` shows. `logos` are the names that have a logo to show: for those the picture, for every
 * other name the monogram. A page that does not pass them shows monograms only, which today is every page.
 */
export function markFor(name: string, logos?: ReadonlySet<string>): InstitutionMarkContent {
  if (logos?.has(name)) return { kind: 'image', src: institutionLogoPath(name) };
  return { kind: 'monogram', text: monogram(name) };
}
