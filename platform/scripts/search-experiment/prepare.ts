/** Offline source-level pilot, not a Lean elaborator. Run with tsx from platform/. */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { documentText, searchTokens } from '../../src/lib/search-ranking';
const [root, out] = process.argv.slice(2);
if (!root || !out) throw Error('Usage: tsx scripts/search-experiment/prepare.ts MATHLIB OUTPUT');
fs.mkdirSync(out, { recursive: true });
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function files(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.lean') ? [path.join(dir, e.name)] : [],
    );
}
const docs = [];
for (const file of files(path.join(root, 'Mathlib')).sort()) {
  const source = fs.readFileSync(file, 'utf8');
  const re = /^(?:@\[[^\n]*\]\s*)?(?:protected\s+)?(?:theorem|lemma)\s+([^\s(:{\[]+)\s*([\s\S]*?)\s*:=/gm;
  for (const match of source.matchAll(re)) {
    const statement = match[0].replace(/\s*:=\s*$/, '');
    // Skip ambiguous extraction, local definitions in binders, and long declarations rather than truncating.
    if (
      statement.includes('\n\n') ||
      [
        ['(', ')'],
        ['{', '}'],
        ['[', ']'],
      ].some(([a, b]) => statement.split(a).length !== statement.split(b).length) ||
      /\bwhere\b/.test(statement) ||
      statement.includes('/-') ||
      statement.includes('--') ||
      statement.length > 500 ||
      !match[2].includes(':')
    )
      continue;
    const prefix = source.slice(Math.max(0, match.index! - 2200), match.index);
    const doc = prefix.match(/\/--((?:(?!\/--)[\s\S])*?)\-\/\s*(?:@\[[^\n]*\]\s*)?$/)?.[1]?.trim() ?? '';
    const moduleName = path
      .relative(root, file)
      .replace(/\.lean$/, '')
      .replaceAll('/', '.');
    const base = { title: match[1], params: { module: moduleName }, statement, description: null };
    const formal = documentText(base);
    const authored = documentText({ ...base, description: doc });
    // Conservative byte cap keeps both complete variants comfortably below BGE-small's 512-token limit.
    if (Buffer.byteLength(authored) > 450) continue;
    const id = `${path.relative(root, file)}:${source.slice(0, match.index).split('\n').length}`;
    docs.push({
      id,
      name: match[1],
      statement,
      description: doc,
      formal,
      authored,
      tokens: { formal: searchTokens(formal), authored: searchTokens(authored) },
    });
  }
}
const selected = docs.sort((a, b) => hash('pilot-v1' + a.id).localeCompare(hash('pilot-v1' + b.id))).slice(0, 10000);
if (selected.length !== 10000) throw Error(`Only ${selected.length} eligible documents`);
fs.writeFileSync(path.join(out, 'corpus.json'), JSON.stringify(selected));
fs.writeFileSync(
  path.join(out, 'manifest.json'),
  JSON.stringify(
    {
      commit: execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      eligible: docs.length,
      selected: selected.length,
      seed: 'pilot-v1',
      maxUtf8Bytes: 450,
      source: 'https://github.com/leanprover-community/mathlib4',
      sourceLevel: true,
    },
    null,
    2,
  ),
);
const descriptive = selected.filter(
  (d) => d.description.length >= 60 && d.description.length <= 220 && !d.description.includes('```'),
);
console.log(JSON.stringify({ eligible: docs.length, selected: selected.length, descriptive: descriptive.length }));
fs.writeFileSync(
  path.join(out, 'query-candidates.json'),
  JSON.stringify(
    descriptive
      .slice(0, 100)
      .map((d) => ({ id: d.id, name: d.name, statement: d.statement, description: d.description })),
    null,
    2,
  ),
);
