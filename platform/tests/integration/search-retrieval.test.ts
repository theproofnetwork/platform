import { createMarket } from '@/server/engine';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { challenges, markets } from '@/db/schema';
import { bm25, SEARCH_VERSION, termCounts } from '@/lib/search-ranking';
import { indexEmbeddings, indexSearchDocuments } from '@/server/search-index';
import { retrieveChallenges } from '@/server/search-retrieval';
import { setSearchAI } from '@/server/embeddings';
import { listMarkets } from '@/server/views';
import { api } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

beforeEach(resetDatabase);
afterEach(() => setSearchAI(null));
afterAll(closePool);
const eligible = sql`select id from challenges`;
const vec = (x: number, y = 0) => [x, y, ...Array(1022).fill(0)];

it('I26-BM25: SQL matches the BM25 formula and indexes source updates/deletions', async () => {
  const trader = await makeTrader('searcher');
  const a = await makeMarket(trader.id, 'rare-a', 'rare rare');
  const b = await makeMarket(trader.id, 'other-b', 'common');
  await indexSearchDocuments(db);
  const docs = await db.execute<{ challenge_id: string; document: string; length: number }>(
    sql`select challenge_id, document, length from search_documents`,
  );
  const doc = docs.rows.find((r) => r.challenge_id === a.challenge.id)!;
  const counts = termCounts(doc.document);
  const hits = await retrieveChallenges({ text: 'rare', mode: 'bm25', eligible }, db);
  const average = docs.rows.reduce((n, r) => n + r.length, 0) / docs.rows.length;
  expect(hits[0].id).toBe(a.challenge.id);
  expect(hits[0].lexical).toBeCloseTo(bm25(counts.rare, 1, doc.length, 2, average), 8);
  await db
    .update(challenges)
    .set({ statement: 'theorem freshword : True := trivial' })
    .where(eq(challenges.id, b.challenge.id));
  await indexSearchDocuments(db);
  expect((await retrieveChallenges({ text: 'freshword', mode: 'bm25', eligible }, db))[0].id).toBe(b.challenge.id);
  await db.execute(sql`delete from search_documents where challenge_id = ${b.challenge.id}`);
  expect((await db.execute(sql`select 1 from search_terms where challenge_id = ${b.challenge.id}`)).rows).toHaveLength(
    0,
  );
});

it('I26-default: keyword is default and explicit BM25 never invokes Workers AI', async () => {
  const run = vi.fn();
  setSearchAI({ run });
  const trader = await makeTrader('searcher');
  await makeMarket(trader.id, 'prime', 'prime');
  await indexSearchDocuments(db);
  const page = await listMarkets({ q: 'prime', limit: 10 }, db);
  expect(page.searchMode).toBe('keyword');
  expect((await listMarkets({ q: 'prime', search: 'bm25', limit: 10 }, db)).searchMode).toBe('bm25');
  expect(page.semantic).toBe(false);
  expect(page.items).toHaveLength(1);
  expect(run).not.toHaveBeenCalled();
  expect((await listMarkets({ q: '"prime"', limit: 10 }, db)).searchMode).toBe('keyword');
});

it('I26-AC3: filters apply before ranking, one market satisfies the conjunction, and pages fill', async () => {
  const trader = await makeTrader('searcher');
  const other = await makeTrader('other');
  const own = await makeMarket(trader.id, 'own', 'prime');
  await makeMarket(other.id, 'other', 'prime prime prime');
  const closed = await makeMarket(trader.id, 'closed', 'prime prime');
  await db
    .update(markets)
    .set({ dueAt: new Date(0) })
    .where(eq(markets.id, closed.marketId));
  // An open market by somebody else on this same challenge must not satisfy both filters.
  await createMarket(
    {
      challengeId: closed.challenge.id,
      verifierId: closed.verifier.id,
      creatorId: other.id,
      dueAt: new Date(Date.now() + 40 * 86400000),
    },
    db,
  );
  await indexSearchDocuments(db);
  const page = await listMarkets({ q: 'prime status:open', search: 'bm25', createdBy: trader.id, limit: 1 }, db);
  expect(page.items.map((r) => r.id)).toEqual([own.marketId]);
  expect(page.nextCursor).toBeNull();
  const first = await listMarkets({ q: 'prime', search: 'bm25', limit: 1 }, db);
  const second = await listMarkets({ q: 'prime', search: 'bm25', limit: 1, cursor: first.nextCursor! }, db);
  expect(first.nextCursor).not.toBeNull();
  expect(second.items[0].id).not.toBe(first.items[0].id);
});

it('I26-CF: background indexing is idempotent and stale in-flight embeddings cannot publish', async () => {
  const trader = await makeTrader('searcher');
  const a = await makeMarket(trader.id, 'prime', 'prime');
  await indexSearchDocuments(db);
  const run = vi.fn(async () => ({ data: [vec(1)] }));
  setSearchAI({ run });
  expect(await indexEmbeddings(db)).toBe(1);
  expect(await indexEmbeddings(db)).toBe(0);
  expect(run).toHaveBeenCalledTimes(1);
  await db.update(challenges).set({ description: 'revised' }).where(eq(challenges.id, a.challenge.id));
  await indexSearchDocuments(db);
  setSearchAI({
    run: async () => {
      await db.update(challenges).set({ description: 'newer revision' }).where(eq(challenges.id, a.challenge.id));
      await indexSearchDocuments(db);
      return { data: [vec(1)] };
    },
  });
  expect(await indexEmbeddings(db)).toBe(0);
  const row = await db.execute<{ embedding: unknown }>(sql`select embedding from search_documents`);
  expect(row.rows[0].embedding).toBeNull();
});

it('I26-AC4: service failure or disabled embeddings returns BM25 with semantic:false', async () => {
  const trader = await makeTrader('searcher');
  await makeMarket(trader.id, 'prime', 'prime');
  await indexSearchDocuments(db);
  await db.execute(
    sql`update search_documents set embedding = ${JSON.stringify(vec(1))}::halfvec, embedding_status = 'ready'`,
  );
  setSearchAI({
    run: async () => {
      throw new Error('offline');
    },
  });
  const page = await listMarkets({ q: 'prime', search: 'hybrid', limit: 10 }, db);
  expect(page.semantic).toBe(false);
  expect(page.searchMode).toBe('bm25');
  expect(page.fallbackReason).toBe('embedding_service_unavailable');
  expect(page.items).toHaveLength(1);
  const run = vi.fn();
  setSearchAI({ run });
  const disabled = await listMarkets({ q: 'prime', search: 'embedding', semanticAllowed: false, limit: 10 }, db);
  expect(disabled.searchMode).toBe('bm25');
  expect(run).not.toHaveBeenCalled();
});

it('I26-dense: cosine ranking is independent of BM25 and model versions never mix', async () => {
  const trader = await makeTrader('searcher');
  const a = await makeMarket(trader.id, 'a', 'prime');
  const b = await makeMarket(trader.id, 'b', 'square');
  await indexSearchDocuments(db);
  for (const [id, vector] of [
    [a.challenge.id, vec(0, 1)],
    [b.challenge.id, vec(1)],
  ] as const)
    await db.execute(
      sql`update search_documents set embedding = ${JSON.stringify(vector)}::halfvec, embedding_status = 'ready' where challenge_id = ${id}`,
    );
  const hits = await retrieveChallenges({ text: 'unrelated', mode: 'embedding', vector: vec(1), eligible }, db);
  expect(hits.map((r) => r.id)).toEqual([b.challenge.id, a.challenge.id]);
  await db.execute(sql`update search_documents set version = 'obsolete' where challenge_id = ${b.challenge.id}`);
  const current = await retrieveChallenges({ text: 'unrelated', mode: 'embedding', vector: vec(1), eligible }, db);
  expect(current.map((r) => r.id)).toEqual([a.challenge.id]);
  await indexSearchDocuments(db);
  const refreshed = await db.execute<{ version: string; embedding: unknown }>(
    sql`select version, embedding from search_documents where challenge_id = ${b.challenge.id}`,
  );
  expect(refreshed.rows[0]).toEqual({ version: SEARCH_VERSION, embedding: null });
});

it('I26-input: oversized untrusted tokens stay lexical-only and cannot poison the indexing queue', async () => {
  const trader = await makeTrader('searcher');
  const a = await makeMarket(trader.id, 'long', 'Long statement');
  await db
    .update(challenges)
    .set({ description: 'x'.repeat(16000) + ' prime' })
    .where(eq(challenges.id, a.challenge.id));
  expect(await indexSearchDocuments(db)).toBe(1);
  const result = await retrieveChallenges({ text: 'prime', mode: 'bm25', eligible }, db);
  expect(result[0].id).toBe(a.challenge.id);
  const run = vi.fn();
  setSearchAI({ run });
  expect(await indexEmbeddings(db)).toBe(0);
  expect(run).not.toHaveBeenCalled();
});

it('I26-exact: qualified names outrank a closer vector and source renames invalidate exact matches', async () => {
  const trader = await makeTrader('searcher');
  const exact = await makeMarket(trader.id, 'exact-name', 'Exact declaration');
  const near = await makeMarket(trader.id, 'near-name', 'Similar declaration');
  await db
    .update(challenges)
    .set({ params: { theorem: 'Nat.Special' } })
    .where(eq(challenges.id, exact.challenge.id));
  await indexSearchDocuments(db);
  for (const [id, vector] of [
    [exact.challenge.id, vec(0, 1)],
    [near.challenge.id, vec(1)],
  ] as const)
    await db.execute(
      sql`update search_documents set embedding = ${JSON.stringify(vector)}::halfvec where challenge_id = ${id}`,
    );
  const ranked = await retrieveChallenges({ text: 'nat.special', mode: 'embedding', vector: vec(1), eligible }, db);
  expect(ranked[0].id).toBe(exact.challenge.id);
  await db
    .update(challenges)
    .set({ params: { theorem: 'Nat.Renamed' } })
    .where(eq(challenges.id, exact.challenge.id));
  // Invalidation is immediate, before the next indexing job.
  expect(await retrieveChallenges({ text: 'Nat.Special', mode: 'bm25', eligible }, db)).toHaveLength(0);
  await indexSearchDocuments(db);
  expect((await retrieveChallenges({ text: 'Nat.Renamed', mode: 'bm25', eligible }, db))[0].id).toBe(
    exact.challenge.id,
  );
});

it('I26-freshness: a ranked page includes filtered keyword matches awaiting the index', async () => {
  const trader = await makeTrader('searcher');
  const indexed = await makeMarket(trader.id, 'indexed', 'prime');
  const edited = await makeMarket(trader.id, 'edited', 'square');
  await indexSearchDocuments(db);
  await db.update(challenges).set({ title: 'prime revised' }).where(eq(challenges.id, edited.challenge.id));
  const added = await makeMarket(trader.id, 'added', 'prime pending');
  const closed = await makeMarket(trader.id, 'closed', 'prime closed');
  await db
    .update(markets)
    .set({ dueAt: new Date(0) })
    .where(eq(markets.id, closed.marketId));
  const filter = { q: 'prime status:open', search: 'bm25' as const, grouped: true, limit: 1 };
  const first = await listMarkets(filter, db);
  expect(first.searchMode).toBe('bm25');
  expect(first.candidateCount).toBe(3);
  expect(first.items.map((item) => item.id)).toEqual([indexed.marketId]);
  const second = await listMarkets({ ...filter, cursor: first.nextCursor! }, db);
  const third = await listMarkets({ ...filter, cursor: second.nextCursor! }, db);
  expect(new Set([...second.items, ...third.items].map((item) => item.id))).toEqual(
    new Set([edited.marketId, added.marketId]),
  );
  expect(third.nextCursor).toBeNull();
  await indexSearchDocuments(db);
  const after = await listMarkets({ ...filter, limit: 10 }, db);
  expect(new Set(after.items.map((item) => item.id))).toEqual(
    new Set([indexed.marketId, edited.marketId, added.marketId]),
  );
});

it('I26-admission: the public ranked budget falls back to keyword search for other callers', async () => {
  const trader = await makeTrader('searcher');
  await makeMarket(trader.id, 'prime', 'prime');
  await indexSearchDocuments(db);
  const admitted = await api('GET', '/markets?q=prime&search=bm25');
  expect(admitted.status).toBe(200);
  expect(admitted.body.searchMode).toBe('bm25');
  await db.execute(sql`update rate_limit_buckets set tokens = 0, updated_at = now() + interval '1 hour'
    where key = 'ranked-search:global'`);
  const fallback = await api('GET', '/markets?q=prime&search=bm25', { headers: { 'cf-connecting-ip': '192.0.2.1' } });
  expect(fallback.status).toBe(200);
  expect(fallback.body.searchMode).toBe('keyword');
  expect(fallback.body.fallbackReason).toBe('ranked_budget_unavailable');
  expect(fallback.body.items).toHaveLength(1);
});
