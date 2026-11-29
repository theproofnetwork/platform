/** Shared by live retrieval and the offline benchmark. No generated prose or proof text. */
export const SEARCH_VERSION = 'qwen3-0.6b-authored-v1';
export const SEARCH_MODES = ['keyword', 'bm25', 'embedding', 'hybrid'] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];
/** Explicit rollout setting; Keyword search remains the default after installing a binding. */
export function defaultSearchMode(): SearchMode {
  const value = process.env.SEARCH_DEFAULT_MODE;
  return SEARCH_MODES.includes(value as SearchMode) ? (value as SearchMode) : 'keyword';
}
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
export const RRF_K = 60;
export const CANDIDATES = 100;
export interface SearchDocument {
  title: string;
  description: string | null;
  statement: string | null;
  params: Record<string, unknown>;
}
export function documentText(d: SearchDocument): string {
  // Keep every formal hypothesis. Oversized documents remain lexical-only, rather than silently truncating.
  const names = Object.entries(d.params)
    .filter(([, v]) => typeof v === 'string')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
  return `Title: ${d.title}\nParameters: ${names}\nDescription: ${d.description ?? ''}\nStatement: ${d.statement ?? ''}`;
}
/** One tokenizer for ingestion, queries and evaluation: names, Unicode, numerals and math operators.
 * No stemming/stop-word removal: 'not', quantifiers and numerical bounds can change a theorem.
 */
export function searchTokens(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .replace(/([\p{Ll}\d])([\p{Lu}])/gu, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+|!=|<=|>=|:=|[=<>∀∃¬∈∉≤≥≠+*^∧∨]/gu) ?? []
  ).filter((term) => term.length <= 128); // Keep untrusted tokens below Postgres index-entry limits.
}
export function termCounts(text: string): Record<string, number> {
  const counts: Record<string, number> = Object.create(null);
  for (const token of searchTokens(text)) counts[token] = (counts[token] ?? 0) + 1;
  return counts;
}
export function bm25(tf: number, df: number, length: number, count: number, average: number): number {
  if (!tf || !count || !average) return 0;
  return (
    (Math.log(1 + (count - df + 0.5) / (df + 0.5)) * (tf * (BM25_K1 + 1))) /
    (tf + BM25_K1 * (1 - BM25_B + (BM25_B * length) / average))
  );
}
export function reciprocalRank(rank: number): number {
  return 1 / (RRF_K + rank);
}
export function fuse(lexical: string[], dense: string[]): string[] {
  const scores = new Map<string, number>();
  for (const list of [lexical, dense])
    list.slice(0, CANDIDATES).forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + reciprocalRank(i + 1)));
  return [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id);
}
