/**
 * Problem tags (`problems.tags`): labels such as "millennium problem" that
 * people find problems by. Pure and client-safe.
 *
 * A tag has one spelling, so "Millennium Problem", "millennium-problem" and
 * "millennium_problem" are one tag: lower case, with dashes, underscores and
 * runs of spaces as one space. Letters of any script and digits are kept
 * ("erdős problem"); anything else is refused, so a tag needs no escaping in
 * a URL path, a search or the page.
 */

/** Tags per problem. */
export const MAX_TAGS = 10;
/** Characters per tag, once normalized. */
export const TAG_MAX_LENGTH = 40;

/** A tag in its one spelling, or `null` when it can't be one. */
export function normalizeTag(raw: string): string | null {
  const tag = raw
    .normalize('NFC')
    .toLocaleLowerCase('en')
    .replace(/[-_\s]+/g, ' ')
    .trim();
  if (tag === '' || tag.length > TAG_MAX_LENGTH) return null;
  // Words of letters and digits, which may hold a ' or . between two of them ("hilbert's", "3.14").
  if (!/^[\p{L}\p{N}]+(?:['.][\p{L}\p{N}]+)*(?: [\p{L}\p{N}]+(?:['.][\p{L}\p{N}]+)*)*$/u.test(tag)) return null;
  return tag;
}

/**
 * A problem's tags as given, normalized, without repeats, in the order given;
 * or the first one that can't be a tag, or too many.
 */
export function normalizeTags(raw: readonly string[]): { tags: string[] } | { error: string } {
  const tags: string[] = [];
  for (const r of raw) {
    const tag = normalizeTag(r);
    if (tag === null) {
      return {
        error: `“${r.slice(0, TAG_MAX_LENGTH + 10)}” is not a tag: up to ${TAG_MAX_LENGTH} letters, digits and spaces`,
      };
    }
    if (!tags.includes(tag)) tags.push(tag);
  }
  if (tags.length > MAX_TAGS) return { error: `at most ${MAX_TAGS} tags` };
  return { tags };
}

/** The search for a tag (`lib/query.ts`'s `tag:` field), quoted when it has spaces. */
export function tagQuery(tag: string): string {
  return tag.includes(' ') ? `tag:"${tag}"` : `tag:${tag}`;
}

/** The home page listing the problems with a tag: its filter bar's tag (#336), shown as a chip. */
export function tagHref(tag: string): string {
  return `/?${new URLSearchParams({ tag }).toString()}`;
}
