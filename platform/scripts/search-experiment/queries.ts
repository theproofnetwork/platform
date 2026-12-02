import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { bm25, searchTokens } from '../../src/lib/search-ranking';
const out = process.argv[2];
type Doc = { id: string; name: string; statement: string; description: string; tokens: Record<string, string[]> };
const docs: Doc[] = JSON.parse(fs.readFileSync(path.join(out, 'corpus.json'), 'utf8'));
const para = JSON.parse(fs.readFileSync(new URL('./paraphrases.json', import.meta.url), 'utf8'));
const queries: { text: string; target: string; category: string }[] = [];
for (const [name, text] of Object.entries(para)) {
  const matches = docs.filter((d: Doc) => d.name === name);
  if (matches.length !== 1) throw Error(`Ambiguous/missing ${name}: ${matches.length}`);
  queries.push({ text: text as string, target: matches[0].id, category: 'paraphrase' });
}
const used = new Set(queries.map((q) => q.target));
for (const d of docs.filter(
  (d: Doc) =>
    d.description.length >= 60 && !/TODO|https:|variant|version|simp|lemma|So-named|Not marked/i.test(d.description),
)) {
  if (used.has(d.id)) continue;
  queries.push({ text: d.description, target: d.id, category: 'copied_docstring' });
  used.add(d.id);
  if (queries.length === 100) break;
}
for (const category of ['identifier', 'formal_fragment']) {
  let n = 0;
  for (const d of docs) {
    if (used.has(d.id)) continue;
    // Unqualified duplicate names are ambiguous: exclude from exact-identifier evaluation.
    if (category === 'identifier' && docs.filter((x: Doc) => x.name === d.name).length !== 1) continue;
    queries.push({
      text: category === 'identifier' ? d.name : d.statement.replace(/^[\s\S]*?\b(?:theorem|lemma)\s+\S+\s*/, ''),
      target: d.id,
      category,
    });
    used.add(d.id);
    if (++n === 50) break;
  }
}
fs.writeFileSync(path.join(out, 'queries.json'), JSON.stringify(queries, null, 2));
const manifestPath = path.join(out, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.sha256 = Object.fromEntries(
  ['corpus.json', 'queries.json'].map((name) => [
    name,
    createHash('sha256')
      .update(fs.readFileSync(path.join(out, name)))
      .digest('hex'),
  ]),
);
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

for (const variant of ['formal', 'authored']) {
  const postings = new Map<string, Map<number, number>>();
  const lengths: number[] = [];
  docs.forEach((d: Doc, i: number) => {
    lengths.push(d.tokens[variant].length);
    for (const t of d.tokens[variant]) {
      if (!postings.has(t)) postings.set(t, new Map());
      const p = postings.get(t)!;
      p.set(i, (p.get(i) ?? 0) + 1);
    }
  });
  const avg = lengths.reduce((a, b) => a + b, 0) / docs.length;
  const rankings = queries.map((q) => {
    const scores = new Map<number, number>();
    for (const t of new Set(searchTokens(q.text))) {
      const p = postings.get(t);
      if (!p) continue;
      for (const [i, tf] of p) scores.set(i, (scores.get(i) ?? 0) + bm25(tf, p.size, lengths[i], docs.length, avg));
    }
    const exact = (i: number) => docs[i].name.toLowerCase() === q.text.toLowerCase();
    return [...scores.keys()]
      .sort((a, b) => Number(exact(b)) - Number(exact(a)) || scores.get(b)! - scores.get(a)! || a - b)
      .slice(0, 100);
  });
  fs.writeFileSync(path.join(out, `bm25-${variant}.json`), JSON.stringify(rankings));
}
console.log('Queries frozen:', queries.length);
