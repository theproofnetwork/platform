/**
 * The options of the home page's Tag filter (#336): the tags that can be chosen, each with its count, as the filter
 * bar lists them. Pure, so it can be tested; `server/views.ts` counts them, `components/FilterBar.tsx` shows them.
 */

/** A tag and how many problems have it: all of them, or those the filter leaves (`listTagFacets`). */
export interface TagCount {
  tag: string;
  problems: number;
}

/** An option of the filter bar's list. */
export interface TagOption {
  value: string;
  label: string;
  /** The count, shown after the name. */
  hint?: string;
}

/**
 * The tags to choose from, with the chosen ones that aren't among them put first, so the viewer can always take them
 * off: a tag from an old link that nobody has, or, when the counts are those under the filter, one that no problem has
 * any more. `zero` is what such a tag shows after its name: "0" for counts under the filter, where a tag that is
 * missing has none; nothing for the plain counts of all problems, where it is simply not a tag in use.
 *
 * Under the filter, "and" tags are on every problem left, so each has as many as there are problems, the most of any
 * tag, and a problem has at most `MAX_TAGS` of them: a chosen tag is missing from a list of any length only when no
 * problem is left.
 */
export function tagOptions(chosen: readonly string[], counts: readonly TagCount[], zero?: string): TagOption[] {
  const listed = new Set(counts.map((t) => t.tag));
  return [
    ...chosen
      .filter((c) => !listed.has(c))
      .map((c) => ({ value: c, label: c, ...(zero !== undefined && { hint: zero }) })),
    ...counts.map((t) => ({ value: t.tag, label: t.tag, hint: String(t.problems) })),
  ];
}
