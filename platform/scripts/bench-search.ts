import 'dotenv/config';
import { parseArgs } from 'node:util';
import { sql } from 'drizzle-orm';

/**
 * How fast search, sorting and links are at the size issue #18 aims for
 * (`docs/ai-notes/search.md`): by default 100,000 challenges with a problem
 * and a market each, 1,000,000 trades and 200,000 comments. It fills a scratch database
 * with made-up rows by SQL (only the reads are measured, so the engine isn't
 * needed), then times each listing the home page and the API make, through the
 * same functions, and prints the median of five runs.
 *
 *   createdb -h 127.0.0.1 -p 55442 -U proofexchange proofexchange_bench   # once
 *   DATABASE_URL=postgres://…/proofexchange_bench npm run db:migrate
 *   npm run bench:search -- --database-url postgres://…/proofexchange_bench
 *
 * It wipes that database first, so it refuses one whose name doesn't end in `_bench`.
 */

const WORDS = [
  'prime',
  'twin',
  'gap',
  'conjecture',
  'collatz',
  'goldbach',
  'riemann',
  'zeta',
  'zero',
  'lemma',
  'bound',
  'graph',
  'coloring',
  'ramsey',
  'number',
  'sum',
  'square',
  'cube',
  'polynomial',
  'root',
  'field',
  'group',
  'ring',
  'ideal',
  'module',
  'manifold',
  'curve',
  'elliptic',
  'modular',
  'form',
  'lattice',
  'packing',
  'sphere',
  'triangle',
  'circle',
  'measure',
  'integral',
  'series',
  'sequence',
  'limit',
  'continuous',
  'compact',
  'dense',
  'finite',
  'infinite',
  'odd',
  'even',
  'perfect',
  'abundant',
  'divisor',
  'congruence',
  'residue',
  'quadratic',
  'diophantine',
  'equation',
  'inequality',
  'convex',
  'matrix',
  'eigenvalue',
  'determinant',
  'permutation',
  'partition',
  'combinatorial',
  'design',
  'code',
  'hamming',
  'entropy',
  'random',
  'walk',
  'percolation',
  'tiling',
  'knot',
  'braid',
  'homology',
  'category',
  'functor',
  'topology',
  'metric',
  'norm',
  'banach',
];

async function main() {
  const { values } = parseArgs({
    options: {
      'database-url': { type: 'string' },
      challenges: { type: 'string', default: '100000' },
      trades: { type: 'string', default: '1000000' },
      comments: { type: 'string', default: '200000' },
      'index-search': { type: 'boolean', default: false },
      reuse: { type: 'boolean', default: false },
    },
  });
  const url = values['database-url'];
  if (!url) throw new Error('usage: npm run bench:search -- --database-url postgres://…/<name>_bench');
  if (!/_bench$/.test(new URL(url).pathname)) throw new Error('refusing a database whose name does not end in _bench');
  process.env.DATABASE_URL = url;
  const n = Number(values.challenges);
  const m = Number(values.trades);
  const k = Number(values.comments);

  // Imported now, so they connect to the database given.
  const { getDb, getPool } = await import('@/db');
  const { recordParticipants } = await import('@/server/participants');
  const { listCommentFeed, listComments } = await import('@/server/comments');
  const { countMarkets, listMarkets } = await import('@/server/views');
  const { standIn } = await import('./stand-in');
  const db = getDb();

  try {
    const timed = async <T>(label: string, run: () => Promise<T>) => {
      const started = performance.now();
      const result = await run();
      console.log(`  ${label}: ${((performance.now() - started) / 1000).toFixed(1)} s`);
      return result;
    };
    // Bulk inserts run past the pool's 15 s statement limit (`db/index.ts`): lift it for each.
    const bulk = (statement: ReturnType<typeof sql>) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`set local statement_timeout = 0`);
        await tx.execute(statement);
      });
    const words = sql.raw(`array[${WORDS.map((w) => `'${w}'`).join(',')}]`);
    const word = sql`(${words})[1 + floor(random() * ${WORDS.length})::int]`;

    if (!values.reuse) {
      console.log(`filling: ${n} challenges and markets, ${m} trades, ${k} comments`);
      await timed('wiped', () =>
        db.execute(sql`truncate table events, rate_limit_buckets, follows, comment_links, challenge_links,
        problem_participants, comment_reactions, comment_mentions, comments, verification_evidence, submissions,
        ledger_entries, positions, orders, outcomes, markets, problems, challenges, verifiers, accounts
        restart identity cascade`),
      );
      await timed('accounts and a verifier', async () => {
        await bulk(sql`insert into accounts (handle, display_name)
        select 'bench-' || g, 'Bench ' || g from generate_series(1, 1000) g`);
        await db.execute(
          sql`insert into accounts (handle, display_name, is_house) values ('bench-house', 'House', true)`,
        );
        await bulk(sql`insert into verifiers (slug, name, repo_url, commit, sha256, folder, image, manifest)
        values ('lean', 'Lean', 'https://github.com/bench/verifiers', repeat('c', 40), repeat('3', 64), 'verifiers/lean',
                'ghcr.io/bench/lean@sha256:' || repeat('d', 64), ${JSON.stringify(standIn)}::jsonb)`);
      });
      await timed('challenges (and their search vectors)', () =>
        bulk(sql`insert into challenges (slug, title, description, verifier_id, params, repo_url, commit, sha256,
          bundle_sha256, statement, created_by)
        select 'c-' || g, initcap(${word} || ' ' || ${word} || ' ' || ${word}),
          'About ' || ${word} || ' and ' || ${word} || ': ' || ${word} || ' ' || ${word} || ' ' || ${word} || '.',
          (select id from verifiers where slug = 'lean'),
          jsonb_build_object('module', 'Bench.C' || g, 'theorem', 'Bench.C' || g || '.main'),
          'https://github.com/bench/challenges', lpad(to_hex(g), 40, '0'), repeat('1', 64), repeat('4', 64),
          '/-- The ' || ${word} || ' ' || ${word} || ' of every ' || ${word} || '. -/' || chr(10) ||
          'theorem main (n : ℕ) : Nat.' || initcap(${word}) || ' n := sorry',
          (select id from accounts where handle = 'bench-' || (1 + g % 1000))
        from generate_series(1, ${n}) g`),
      );
      await timed('problems, markets and outcomes', async () => {
        // One problem per challenge, with its id, as migration 0010 made them.
        await bulk(sql`insert into problems (id, slug, title, description, created_by, created_at)
        select id, slug, title, description, created_by, created_at from challenges`);
        await bulk(sql`insert into markets (slug, problem_id, challenge_id, verifier_id, due_at, b, collateral_micro,
          maker_account_id, created_by, headline, created_at)
        select 'm-' || c.slug, c.id, c.id, v.id, now() + (random() * 760 - 30) * interval '1 day', 144.27, 100000000,
          h.id, c.created_by, random(), now() - random() * interval '365 days'
        from challenges c, verifiers v, (select id from accounts where is_house) h`);
        await bulk(sql`insert into outcomes (market_id, label, ordinal)
        select id, 'yes', 0 from markets union all select id, 'no', 1 from markets`);
      });
      await timed('trades, most of them on a few popular markets', async () => {
        // A plain table, not a temporary one: the pool may run each statement on another connection.
        await db.execute(sql`drop table if exists bench_markets`);
        await bulk(sql`create unlogged table bench_markets as
        select row_number() over (order by m.id) - 1 as i, m.id, m.problem_id, o.id as yes
        from markets m join outcomes o on o.market_id = m.id and o.ordinal = 0`);
        await db.execute(sql`create index on bench_markets (i)`);
        await bulk(sql`insert into orders (account_id, market_id, outcome_id, shares_micro, cost_micro,
          price_before, price_after, created_at)
        select a.id, b.id, b.yes, 1000000, (100000 + random() * 50000000)::bigint, 0.5, 0.51,
          now() - power(random(), 2) * interval '60 days'
        from generate_series(1, ${m}) g
        cross join lateral (select floor(${n} * power(random(), 3))::bigint + 0 * g as i,
                                   1 + floor(random() * 1000)::int + 0 * g as a) r
        join bench_markets b on b.i = r.i
        join accounts a on a.handle = 'bench-' || r.a`);
        await bulk(sql`update markets m set volume_micro = t.v, order_count = t.c, last_trade_at = t.last
        from (select market_id, sum(abs(cost_micro)) v, count(*) c, max(created_at) last from orders group by market_id) t
        where t.market_id = m.id`);
      });
      await timed('comments and links', async () => {
        await bulk(sql`insert into comments (problem_id, account_id, body, created_at)
        select b.problem_id, a.id, 'On ' || ${word} || ': ' || ${word} || ' ' || ${word} || '.', now() - random() * interval '90 days'
        from generate_series(1, ${k}) g
        cross join lateral (select floor(${n} * power(random(), 2))::bigint + 0 * g as i,
                                   1 + floor(random() * 1000)::int + 0 * g as a) r
        join bench_markets b on b.i = r.i
        join accounts a on a.handle = 'bench-' || r.a`);
        await bulk(sql`insert into comment_links (comment_id, problem_id)
        select c.id, b.problem_id from (select id from comments order by random() limit ${Math.floor(k / 20)}) c
        cross join lateral (select floor(${n} * random())::bigint + 0 * length(c.id::text) as i) r
        join bench_markets b on b.i = r.i
        on conflict do nothing`);
        await bulk(sql`insert into challenge_links (challenge_id, problem_id)
        select c.id, b.problem_id from (select id from challenges order by random() limit ${Math.floor(n / 5)}) c
        cross join lateral (select floor(${n} * random())::bigint + 0 * length(c.id::text) as i) r
        join bench_markets b on b.i = r.i
        on conflict do nothing`);
      });
      await db.execute(sql`drop table bench_markets`);
      await timed('recordParticipants (what migration 0013 and npm run search:backfill do)', () =>
        recordParticipants(db),
      );
      await bulk(sql`update problems p set last_comment_at = c.latest
      from (select problem_id, max(created_at) latest from comments group by problem_id) c where c.problem_id = p.id`);
    }
    if (values['index-search']) {
      const { indexSearchDocuments } = await import('@/server/search-index');
      await timed('index BM25 documents (no AI calls)', async () => {
        while (await indexSearchDocuments(db, 500)) {
          /* bounded transactions */
        }
      });
    }
    await timed('vacuum analyze', () => db.execute(sql`vacuum analyze`));

    const busy = await db.execute<{ problem_id: string }>(
      sql`select problem_id from markets order by order_count desc limit 1`,
    );
    const busiest = busy.rows[0];
    const author = await db.execute<{ id: string }>(sql`select id from accounts where handle = 'bench-1'`);
    const linked = await db.execute<{ problem_id: string }>(sql`select problem_id from challenge_links
      group by problem_id order by count(*) desc limit 1`);
    // And the rarest: a problem that one text links to. A query that walked every comment or market until
    // it had a page would take longest for these (the review of #24). A small fill may have none.
    const once = async (query: ReturnType<typeof sql>) =>
      (await db.execute<{ id: string }>(query)).rows[0]?.id as string | undefined;
    const commentedOnce = await once(
      sql`select problem_id as id from comment_links group by problem_id having count(*) = 1 limit 1`,
    );
    const linkedOnce = await once(
      sql`select problem_id as id from challenge_links group by problem_id having count(*) = 1 limit 1`,
    );

    const page = { limit: 50 } as const;
    const home = { status: 'open', grouped: true } as const;
    type Filter = Parameters<typeof listMarkets>[0];
    const listings: [string, () => Promise<unknown>][] = [
      // What the home page runs for its list: the page and the count beside it.
      ...(
        [
          ['home, newest', {}],
          ['home, most participants this week', { sort: 'participants' }],
          ['home, ending soon', { sort: 'ending' }],
          ['home, recently active', { sort: 'active' }],
          ['search "prime conjecture", keyword', { q: 'prime conjecture', search: 'keyword' }],
          ['search "prime conjecture", BM25', { q: 'prime conjecture', search: 'bm25' }],
          ['search "prim" (half-typed), best match', { q: 'prim' }],
          ['search with filters', { q: 'prime -twin yes>=50 due<2028' }],
        ] as [string, Partial<Filter>][]
      ).map(([label, filter]): [string, () => Promise<unknown>] => [
        label,
        () => Promise.all([listMarkets({ ...home, ...filter, ...page }), countMarkets({ ...home, ...filter })]),
      ]),
      // The home page's trending section (issue #76), in place of the full list.
      ['home, trending, top 10', () => listMarkets({ ...home, sort: 'trending', limit: 10, summary: true })],
      ['API, all markets, most participants', () => listMarkets({ sort: 'participants', ...page })],
      ['API, all markets, trending', () => listMarkets({ sort: 'trending', ...page })],
      [
        'API, all markets, most participants, page 20',
        () => listMarkets({ sort: 'participants', ...page, cursor: Buffer.from('+950').toString('base64url') }),
      ],
      ['linkedFrom (what it links to)', () => listMarkets({ linkedFrom: linked.rows[0].problem_id, ...page })],
      ['linksTo (what links to it)', () => listMarkets({ linksTo: linked.rows[0].problem_id, ...page })],
      ...(linkedOnce
        ? [
            ['linksTo, linked from one description', () => listMarkets({ linksTo: linkedOnce, ...page })] as [
              string,
              () => Promise<unknown>,
            ],
          ]
        : []),
      ["a user's markets", () => listMarkets({ createdBy: author.rows[0].id, grouped: true, ...page })],
      ['comment feed', () => listCommentFeed({ limit: 20 })],
      ['comment feed, linksTo', () => listCommentFeed({ linksTo: busiest.problem_id, limit: 20 })],
      ...(commentedOnce
        ? [
            [
              'comment feed, linksTo, linked from one comment',
              () => listCommentFeed({ linksTo: commentedOnce, limit: 20 }),
            ] as [string, () => Promise<unknown>],
          ]
        : []),
      ['comment feed, author', () => listCommentFeed({ authorId: author.rows[0].id, limit: 20 })],
      ['busiest discussion, newest', () => listComments(busiest.problem_id, { limit: 20 })],
      ['busiest discussion, most replies', () => listComments(busiest.problem_id, { limit: 20, sort: 'replies' })],
    ];

    console.log('\nmedian of 5 runs, after one warm-up:');
    for (const [label, run] of listings) {
      await run();
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const started = performance.now();
        await run();
        times.push(performance.now() - started);
      }
      const median = times.toSorted((a, b) => a - b)[2];
      console.log(`  ${label.padEnd(44)} ${median.toFixed(1).padStart(8)} ms`);
    }
  } finally {
    await getPool().end();
  }
}

main().catch((err) => {
  // Drizzle wraps a database error; its cause says what went wrong.
  console.error(
    err instanceof Error ? (err.cause instanceof Error ? `${err.message}\n${err.cause.message}` : err.message) : err,
  );
  process.exit(1);
});
