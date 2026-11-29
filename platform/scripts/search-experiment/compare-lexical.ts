import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { createDb, createPool } from '@/db';
import { normalizeSearch } from '@/lib/search';
import { listMarkets } from '@/server/views';
import { indexSearchDocuments } from '@/server/search-index';
import { standIn } from '../stand-in';

const scaleOnly = process.argv.includes('--scale-only');
const retriesOnly = process.argv.includes('--reformulations');
const [input, output, scaleUrl] = process.argv
  .slice(2)
  .filter((arg) => !['--scale-only', '--reformulations'].includes(arg));
const evalUrl = process.env.DATABASE_URL;
if (!input || !output || !evalUrl)
  throw Error('Usage: DATABASE_URL=…_bench tsx compare-lexical.ts PILOT_DIR OUTPUT_DIR [SCALE_DB_URL]');
for (const url of [evalUrl, scaleUrl].filter((u) => u !== undefined)) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1'].includes(parsed.hostname) || !parsed.pathname.endsWith('_bench')) {
    throw Error('Use a local database with a name ending in _bench');
  }
}
fs.mkdirSync(output, { recursive: true });
type Doc = { id: string; name: string; statement: string; description: string };
type Query = { text: string; target: string | null; category: string };
const manifest = JSON.parse(fs.readFileSync(path.join(input, 'manifest.json'), 'utf8'));
function readFrozen<T>(name: string): T {
  const bytes = fs.readFileSync(path.join(input, name));
  if (createHash('sha256').update(bytes).digest('hex') !== manifest.sha256[name])
    throw Error(`Fixture hash mismatch: ${name}`);
  return JSON.parse(bytes.toString('utf8')) as T;
}
const corpus = readFrozen<Doc[]>('corpus.json');
const frozen = readFrozen<Query[]>('queries.json');
const docs = new Map(corpus.map((d) => [d.id, d]));
const moduleOf = (d: Doc) =>
  d.id
    .split(':')[0]
    .replace(/\.lean$/, '')
    .replaceAll('/', '.');
const identifiers = frozen.filter((q) => q.category === 'identifier');
const queries: Query[] = [
  ...frozen,
  ...identifiers
    .slice(0, 20)
    .map((q) => ({ ...q, text: `${q.text} module:${moduleOf(docs.get(q.target!)!)}`, category: 'module_filter' })),
  ...identifiers
    .slice(20, 40)
    .map((q) => ({ ...q, text: `${q.text} zzlexicalnovelterm`, category: 'identifier_plus_noise' })),
  ...identifiers
    .slice(0, 20)
    .map((q) => ({ ...q, target: null, text: `${q.text} module:zzlexicalnonexistent`, category: 'impossible_filter' })),
  ...Array.from({ length: 20 }, (_, i) => ({
    text: `zzlexicalnovel${i}x corpusunknown${i}z`,
    target: null,
    category: 'unknown_terms',
  })),
];
const modes = ['keyword', 'bm25'] as const;
const pool = createPool(evalUrl);
const db = createDb(pool);
const idToSource = new Map<string, string>();
const uniqueSlug = (i: number) => `lexical-eval-${String(i).padStart(5, '0')}`;

async function fill() {
  if ((await db.execute(sql`select 1 from challenges limit 1`)).rows.length)
    throw Error('The evaluation database must start empty');
  await db.execute(
    sql`insert into accounts (handle, display_name, is_house) values ('lexical-eval', 'Evaluation', true)`,
  );
  await db.execute(sql`insert into verifiers (slug, name, repo_url, commit, sha256, folder, image, manifest)
    values ('lean', 'Lean', 'https://github.com/leanprover-community/mathlib4', repeat('c',40), repeat('3',64), 'lean',
    'ghcr.io/bench/lean@sha256:' || repeat('d',64), ${JSON.stringify(standIn)}::jsonb)`);
  for (let offset = 0; offset < corpus.length; offset += 500) {
    const batch = corpus.slice(offset, offset + 500).map((d, i) => ({
      slug: uniqueSlug(offset + i),
      title: d.name,
      description: d.description || null,
      statement: d.statement,
      module: moduleOf(d),
      n: offset + i,
    }));
    const inserted = await db.execute<{ id: string; slug: string }>(sql`insert into challenges
      (slug,title,description,statement,params,verifier_id,repo_url,commit,sha256,bundle_sha256,created_by)
      select x.slug,x.title,x.description,x.statement,jsonb_build_object('module',x.module,'theorem',x.title),v.id,
        'https://github.com/leanprover-community/mathlib4',lpad(to_hex(x.n),40,'0'),repeat('1',64),repeat('2',64),a.id
      from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) as x(slug text,title text,description text,statement text,module text,n int), verifiers v, accounts a
      returning id,slug`);
    for (const r of inserted.rows) idToSource.set(r.id, corpus[Number(r.slug.slice(-5))].id);
  }
  await db.execute(sql`insert into problems (id,slug,title,description,created_by,created_at)
    select id,slug,title,description,created_by,created_at from challenges`);
  await db.execute(sql`insert into markets (slug,problem_id,challenge_id,verifier_id,due_at,b,collateral_micro,maker_account_id,created_by,headline,created_at)
    select 'm-'||slug,id,id,verifier_id,'2099-01-01',144.27,100000000,created_by,created_by,0.5,
      '2026-01-01'::timestamp + substring(slug from '[0-9]+$')::int * interval '1 second' from challenges`);
  await db.execute(sql`insert into outcomes (market_id,label,ordinal)
    select id,'yes',0 from markets union all select id,'no',1 from markets`);
}

async function relevance(variant: string) {
  while (await indexSearchDocuments(db, 500)) {
    /* drain the corpus */
  }
  await db.execute(sql`vacuum analyze`);
  const lines: unknown[] = [];
  for (const [i, q] of queries.entries()) {
    for (const mode of i % 2 === 0 ? modes : [...modes].reverse()) {
      const text = normalizeSearch(q.text) ?? undefined;
      const page = await listMarkets({ q: text, search: mode, limit: 20, grouped: true, summary: true }, db);
      const results = page.items.map((m) => idToSource.get(m.problem.id)!);
      if (results.some((id) => id === undefined)) throw Error('Unknown result ID');
      lines.push({
        variant,
        i,
        ...q,
        normalized: text,
        mode,
        actual: page.searchMode,
        rank: q.target ? results.indexOf(q.target) + 1 : null,
        results,
      });
    }
  }
  fs.writeFileSync(path.join(output, `relevance-${variant}.json`), JSON.stringify(lines));
  console.log(`${variant}: ${queries.length} queries per mode`);
}

async function load(
  database: ReturnType<typeof createDb>,
  label: string,
  texts: string[],
  count: number,
  grouped = true,
) {
  const observations = [];
  for (const concurrency of [1, 4, 8]) {
    // Reverse the order at the middle setting. All samples use the same query mix for both modes.
    for (const mode of concurrency === 4 ? [...modes].reverse() : modes) {
      const read = (q: string) =>
        listMarkets({ q: normalizeSearch(q) ?? undefined, search: mode, limit: 20, grouped, summary: true }, database);
      for (const text of texts) await read(text);
      const timings: number[] = [];
      let next = 0;
      let errors = 0;
      let fallbacks = 0;
      const start = performance.now();
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          for (;;) {
            const i = next++;
            if (i >= count) return;
            const before = performance.now();
            try {
              const page = await read(texts[i % texts.length]);
              fallbacks += Number(mode !== page.searchMode);
              timings.push(performance.now() - before);
            } catch (error) {
              errors++;
              console.error(error);
            }
          }
        }),
      );
      const elapsed = performance.now() - start;
      timings.sort((a, b) => a - b);
      const percentile = (p: number) => timings[Math.ceil(timings.length * p) - 1];
      const row = {
        label,
        concurrency,
        mode,
        count,
        errors,
        fallbacks,
        p50: percentile(0.5),
        p95: percentile(0.95),
        qps: ((count - errors) * 1000) / elapsed,
        timings,
      };
      observations.push(row);
      console.log(label, concurrency, mode, 'p95', row.p95?.toFixed(1), 'qps', row.qps.toFixed(1), 'errors', errors);
      fs.writeFileSync(path.join(output, `load-${label}.json`), JSON.stringify(observations));
    }
  }
}

async function reformulations() {
  const paraphrases = frozen.filter((q) => q.category === 'paraphrase');
  const rewrites: string[][] = JSON.parse(fs.readFileSync(new URL('./reformulations.json', import.meta.url), 'utf8'));
  if (rewrites.length !== paraphrases.length || rewrites.some((r) => r.length !== 3))
    throw Error('Expected three rewrites per paraphrase');
  const fixture = await db.execute<{ id: string; slug: string; description: string | null }>(
    sql`select id,slug,description from challenges`,
  );
  if (
    fixture.rows.length !== corpus.length ||
    fixture.rows.some((r) => !/^lexical-eval-\d{5}$/.test(r.slug) || r.description !== null)
  ) {
    throw Error('Run reformulations on the same evaluation database, immediately after the formal-text run');
  }
  for (const row of fixture.rows) idToSource.set(row.id, corpus[Number(row.slug.slice(-5))].id);
  const lines = [];
  for (const variant of ['formal', 'authored']) {
    if (variant === 'authored') {
      const values = fixture.rows.flatMap((r) => {
        const description = docs.get(idToSource.get(r.id)!)!.description;
        return description ? [{ id: r.id, description }] : [];
      });
      await db.execute(sql`update challenges c set description = x.description
        from jsonb_to_recordset(${JSON.stringify(values)}::jsonb) as x(id uuid, description text) where c.id = x.id`);
      while (await indexSearchDocuments(db, 500)) {
        /* rebuild restored descriptions */
      }
      await db.execute(sql`vacuum analyze`);
    }
    for (const [i, q] of paraphrases.entries()) {
      for (const [attempt, phrase] of [q.text, ...rewrites[i]].entries()) {
        for (const mode of modes) {
          const page = await listMarkets(
            { q: normalizeSearch(phrase) ?? undefined, search: mode, limit: 20, summary: true },
            db,
          );
          lines.push({
            variant,
            i,
            attempt,
            phrase,
            mode,
            actual: page.searchMode,
            rank: page.items.findIndex((m) => idToSource.get(m.problem.id) === q.target) + 1,
            returned: page.items.length,
          });
        }
      }
    }
    console.log('reformulations', variant, paraphrases.length, 'queries, four attempts per mode');
  }
  fs.writeFileSync(path.join(output, 'reformulations.json'), JSON.stringify(lines));
}

try {
  if (retriesOnly) await reformulations();
  const testMix = [
    'prime',
    'prime divisor',
    'finite dimensional linear map',
    'continuous function',
    'polynomial roots',
    'orthogonal projection',
    'compact space',
    'matrix determinant',
    'group order prime',
    'measure integral',
    'prime status:open',
    'linear module',
  ];
  if (!scaleOnly && !retriesOnly) {
    await fill();
    await relevance('authored');
    await load(db, '10k', testMix, 120);
    await db.execute(sql`update challenges set description = null where description is not null`);
    await db.execute(sql`update problems set description = null where description is not null`);
    await relevance('formal');
  }
  if (scaleUrl && !retriesOnly) {
    const scalePool = createPool(scaleUrl);
    try {
      const scaleDb = createDb(scalePool);
      await load(scaleDb, '100k', testMix, 72);
      await load(scaleDb, '100k-api', testMix, 72, false);
    } finally {
      await scalePool.end();
    }
  } else if (scaleOnly) {
    throw Error('--scale-only requires the scale database URL');
  }
} finally {
  await pool.end();
}
