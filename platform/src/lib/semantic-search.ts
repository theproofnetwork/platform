import type { SearchNode } from './query';

/** Only positive free text is embedded. Boolean/phrase searches keep their exact keyword semantics. */
export function semanticParts(node: SearchNode | null): { text: string; filters: SearchNode | null } | null {
  if (!node) return null;
  const words: string[] = [];
  const filters: SearchNode[] = [];
  function visit(n: SearchNode): boolean {
    if (n.kind === 'and') return n.items.every(visit);
    if (n.kind === 'text') {
      if (n.include.some((w) => w.includes('"'))) return false;
      words.push(...n.include);
      if (n.exclude.length) filters.push({ ...n, include: [] });
      return true;
    }
    if (n.kind === 'or' || n.kind === 'not') {
      const containsText = (v: SearchNode): boolean =>
        v.kind === 'text' ||
        (v.kind === 'not' ? containsText(v.item) : (v.kind === 'and' || v.kind === 'or') && v.items.some(containsText));
      if (containsText(n)) return false;
    }
    filters.push(n);
    return true;
  }
  if (!visit(node) || !words.length) return null;
  return { text: words.join(' '), filters: filters.length ? { kind: 'and', items: filters } : null };
}
