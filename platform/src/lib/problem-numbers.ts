/**
 * Problems' short ids (issue #38): every problem has a number, counting up
 * from {@link FIRST_PROBLEM_NUMBER} in the order problems were made, written
 * `P<number>` ("P123"). `P123` in a comment or a description links to the
 * problem and is recorded as a link (`lib/markdown.ts`, `lib/market-links.ts`).
 * Its pages: `lib/links.ts` `problemPath`. Pure and client-safe.
 */

export const FIRST_PROBLEM_NUMBER = 100;

/** "P123". */
export function shortId(number: number): string {
  return `P${number}`;
}

/** The largest number taken as a problem's: beyond it, a reference is ordinary text (and fits Postgres' `integer`). */
const MAX_NUMBER = 2_000_000_000;

/**
 * `P123` in running text: a capital P, then a number of 3 or more digits with
 * no leading zero (ids start at 100, so "step P1" stays text), as a word of
 * its own, so not "MP123", "P123x" or a part of a path ("/P123").
 */
const REF = /(?<![\p{L}\p{N}_/-])P([1-9]\d{2,9})(?![\p{L}\p{N}_])/gu;

/** `text` cut at its `P123` references: strings, and the references as `{ number, text }`. */
export function splitProblemRefs(text: string): (string | { number: number; text: string })[] {
  const parts: (string | { number: number; text: string })[] = [];
  let at = 0;
  for (const m of text.matchAll(REF)) {
    const number = Number(m[1]);
    if (number > MAX_NUMBER) continue;
    if (m.index > at) parts.push(text.slice(at, m.index));
    parts.push({ number, text: m[0] });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

/** The problem number a reference names, `123` or `P123` (any case), or null. */
export function numberOfRef(ref: string): number | null {
  const m = /^[pP]?([1-9]\d{0,9})$/.exec(ref);
  if (!m) return null;
  const n = Number(m[1]);
  return n <= MAX_NUMBER ? n : null;
}

/**
 * Whether a slug looks like a problem number ("123", "p123"): a problem's slug
 * never may, so `/problems/<ref>` and `/p/<ref>` can't be read two ways.
 */
export function looksLikeNumber(slug: string): boolean {
  return /^p?\d+$/i.test(slug);
}
