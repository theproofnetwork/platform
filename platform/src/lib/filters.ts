/**
 * What the filter bar (`components/FilterBar.tsx`, #336) does apart from the page: finding a name as it is typed,
 * and the address a choice leads to. Pure, so it can be tested.
 */

/** Lower case and without accents, so "zurich" finds "Zürich". */
function plain(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * The items whose name contains every word typed, in any case and with or without accents, the best first: a name
 * that starts with what was typed, then one with a word that does, then the rest, each group in the order given.
 * Nothing typed: all of them.
 */
export function searchNames<T>(items: readonly T[], query: string, name: (item: T) => string): T[] {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...items];
  const first = words[0];
  const scored: { item: T; at: number; score: number }[] = [];
  items.forEach((item, at) => {
    const text = plain(name(item));
    if (!words.every((w) => text.includes(w))) return;
    const score = text.startsWith(first) ? 0 : text.split(/[\s\-_/.,:()]+/).some((w) => w.startsWith(first)) ? 1 : 2;
    scored.push({ item, at, score });
  });
  return scored.sort((a, b) => a.score - b.score || a.at - b.at).map((s) => s.item);
}

/** Whether the text contains every word of the query, in any case and with or without accents; no query matches all. */
export function nameMatches(query: string, ...texts: string[]): boolean {
  const words = plain(query).split(/\s+/).filter(Boolean);
  const text = plain(texts.join(' '));
  return words.every((w) => text.includes(w));
}

/** A parameter's value in an address: one, several (it is given more than once), or none. */
export type Param = string | readonly string[] | null | undefined;

const listOf = (p: Param): string[] => (p === null || p === undefined ? [] : typeof p === 'string' ? [p] : [...p]);

/** Whether two lists have the same values, in any order. */
export function sameValues(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');
}

/**
 * What a parameter that may be given more than once says: each value trimmed, without blanks and repeats, at most
 * `limit` of them (an address can say anything).
 */
export function many(v: string | readonly string[] | undefined, limit = 30): string[] {
  const seen = new Set(
    listOf(v)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return [...seen].slice(0, limit);
}

/** How a filter with several values combines them: `?match=any` is "or", anything else "and" (#336). */
export function matchOf(v: string | readonly string[] | undefined): 'and' | 'or' {
  return listOf(v)[0] === 'any' ? 'or' : 'and';
}

/** The values in the order of `order`, the ones it doesn't know last, in the order given: one list has one address. */
export function inOrder<T extends string>(values: readonly T[], order: readonly string[]): T[] {
  const at = (v: T) => {
    const i = order.indexOf(v);
    return i < 0 ? order.length : i;
  };
  return values
    .map((v, i) => ({ v, i }))
    .sort((a, b) => at(a.v) - at(b.v) || a.i - b.i)
    .map((x) => x.v);
}

/** "a", "a and b", "a, b and c"; past `max`, "a, b and 3 more". For a chip that has to stay short. */
export function joinWords(items: readonly string[], word: 'and' | 'or', max = 3): string {
  if (items.length <= 1) return items[0] ?? '';
  const shown = items.length > max ? items.slice(0, max - 1) : items;
  const rest = items.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} ${word} ${rest} more`;
  return `${shown.slice(0, -1).join(', ')} ${word} ${shown[shown.length - 1]}`;
}

/**
 * The address of `path` with these parameters: `params` are the ones now, `patch` changes them (`null` removes one),
 * and a parameter at its default is left out, so one list has one address. A parameter with several values is
 * written once for each (`?tag=a&tag=b`), and is at its default when it has the same values in any order.
 */
export function hrefWith(
  path: string,
  params: Record<string, Param>,
  patch: Record<string, Param>,
  defaults: Record<string, string | readonly string[]> = {},
): string {
  const merged: Record<string, Param> = { ...params, ...patch };
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(merged)) {
    const given = listOf(value).filter((v) => v !== '');
    if (given.length === 0) continue;
    const dflt = defaults[key];
    if (dflt !== undefined && sameValues(given, listOf(dflt))) continue;
    for (const v of given) query.append(key, v);
  }
  const q = query.toString();
  return q ? `${path}?${q}` : path;
}
