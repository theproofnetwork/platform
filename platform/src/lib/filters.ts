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

/**
 * The address of `path` with these parameters: `params` are the ones now, `patch` changes them (`null` removes one),
 * and a parameter at its default is left out, so one list has one address.
 */
export function hrefWith(
  path: string,
  params: Record<string, string | null | undefined>,
  patch: Record<string, string | null>,
  defaults: Record<string, string> = {},
): string {
  const merged: Record<string, string | null | undefined> = { ...params, ...patch };
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(merged)) {
    if (value === null || value === undefined || value === '' || value === defaults[key]) continue;
    query.set(key, value);
  }
  const q = query.toString();
  return q ? `${path}?${q}` : path;
}
