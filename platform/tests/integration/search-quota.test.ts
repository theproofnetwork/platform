import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { challenges } from '@/db/schema';
import { setSearchAI } from '@/server/embeddings';
import { indexEmbeddings, indexSearchDocuments } from '@/server/search-index';
import {
  admitInference,
  budgetTokens,
  DOCUMENT_MAX_TOKENS,
  embedQuery,
  estimateTokens,
  QUERY_MAX_TOKENS,
  searchQuotas,
  warnOfSearchSpend,
} from '@/server/search-quota';
import { MemoryAlarms } from '@/server/verification/alarms';
import { listMarkets } from '@/server/views';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase } from './helpers';

/** Paid search inference behind shared, atomic quotas (#26). The AI binding is always a mock. */

beforeEach(resetDatabase);
afterEach(() => {
  setSearchAI(null);
  vi.unstubAllEnvs();
});
afterAll(closePool);

const vec = (x: number, y = 0) => [x, y, ...Array(1022).fill(0)];
type Run = (model: string, input: Record<string, unknown>) => Promise<unknown>;
const answering = (): ReturnType<typeof vi.fn<Run>> => vi.fn<Run>(async () => ({ data: [vec(1)] }));

/** A market whose challenge is embedded, so a search by meaning asks the model for the query's vector. */
async function embeddedMarket(slug = 'prime') {
  const trader = await makeTrader(`searcher-${slug}`);
  const market = await makeMarket(trader.id, slug, `${slug} numbers`);
  await indexSearchDocuments(db);
  await db.execute(sql`update search_documents set embedding = ${JSON.stringify(vec(1))}::halfvec,
    embedding_status = 'ready' where challenge_id = ${market.challenge.id}`);
  return market;
}

/** Each query differs, so none comes from the isolate's cache. */
let n = 0;
const search = (identity: string) =>
  listMarkets({ q: `prime numbers ${++n}`, search: 'hybrid', searchIdentity: identity, limit: 10 }, db);

const days = async () =>
  Object.fromEntries(
    (
      await db.execute<{ key: string; attempts: number }>(sql`select key, attempts from search_inference_days`)
    ).rows.map((r) => [r.key, r.attempts]),
  );
const spent = async () =>
  Number(
    (await db.execute<{ tokens: string }>(sql`select coalesce(sum(tokens), 0) as tokens from search_inference_spend`))
      .rows[0].tokens,
  );
const setSpent = (tokens: number) =>
  db.execute(sql`insert into search_inference_spend (month, tokens)
    values (to_char(now() at time zone 'utc', 'YYYY-MM'), ${tokens})
    on conflict (month) do update set tokens = excluded.tokens`);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
}

describe('F-26-AC1: per identity, a day of attempts and calls at once', () => {
  it('falls back to keyword search past the daily attempts, for that identity only', async () => {
    vi.stubEnv('SEARCH_IDENTITY_DAILY_ATTEMPTS', '2');
    await embeddedMarket();
    const run = answering();
    setSearchAI({ run });
    expect((await search('account:a')).semantic).toBe(true);
    expect((await search('account:a')).semantic).toBe(true);
    const third = await search('account:a');
    expect(third).toMatchObject({ semantic: false, searchMode: 'bm25', fallbackReason: 'semantic_quota_exhausted' });
    expect(third.items).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect((await search('account:b')).semantic).toBe(true);
    expect(await days()).toMatchObject({ 'identity:account:a': 2, 'identity:account:b': 1, 'site:query': 3 });
  });

  it('counts the API caller: an account across its keys, and an IP when signed out', async () => {
    vi.stubEnv('SEARCH_IDENTITY_DAILY_ATTEMPTS', '1');
    await embeddedMarket();
    setSearchAI({ run: answering() });
    const { account, token } = await personWithToken('reader');
    const get = (q: string, opts: Parameters<typeof api>[2]) =>
      api('GET', `/markets?q=${encodeURIComponent(q)}&search=hybrid`, opts);
    expect((await get('prime one', { token })).body.semantic).toBe(true);
    const refused = await get('prime two', { token });
    expect(refused.status).toBe(200);
    expect(refused.body).toMatchObject({ semantic: false, fallbackReason: 'semantic_quota_exhausted' });
    expect((await get('prime three', { headers: { 'cf-connecting-ip': '192.0.2.7' } })).body.semantic).toBe(true);
    expect(await days()).toMatchObject({ [`identity:account:${account.id}`]: 1, 'identity:ip:192.0.2.7': 1 });
  });

  it('allows two calls at once per identity, and a crashed call’s slot runs out', async () => {
    await embeddedMarket();
    const gate = deferred();
    const run = vi.fn<Run>(async () => {
      await gate.promise;
      return { data: [vec(1)] };
    });
    setSearchAI({ run });
    const first = search('account:a');
    const second = search('account:a');
    await until(() => run.mock.calls.length === 2);
    const third = await search('account:a');
    expect(third).toMatchObject({ semantic: false, fallbackReason: 'semantic_quota_exhausted' });
    expect((await admitInference({ kind: 'query', identity: 'account:b', tokens: 1 }, db)).ok).toBe(true);
    gate.resolve();
    expect((await first).semantic).toBe(true);
    expect((await second).semantic).toBe(true);
    // Slots are given back; account:b's admission above never was, as if its request had crashed.
    expect((await search('account:a')).semantic).toBe(true);
    const crashed = await admitInference({ kind: 'query', identity: 'account:b', tokens: 1 }, db);
    expect(crashed.ok).toBe(true);
    expect((await search('account:b')).fallbackReason).toBe('semantic_quota_exhausted');
    await db.execute(sql`update search_inference_slots set expires_at = now() - interval '1 second'`);
    expect((await search('account:b')).semantic).toBe(true);
  });
});

describe('F-26-AC2: site-wide, a day of attempts and calls at once', () => {
  it('falls back for everyone past the site’s daily query attempts; documents count apart', async () => {
    vi.stubEnv('SEARCH_SITE_DAILY_QUERY_ATTEMPTS', '2');
    vi.stubEnv('SEARCH_SITE_DAILY_DOCUMENT_ATTEMPTS', '1');
    await embeddedMarket();
    const trader = await makeTrader('writer');
    await makeMarket(trader.id, 'square', 'square');
    await makeMarket(trader.id, 'cube', 'cube');
    await indexSearchDocuments(db);
    const run = answering();
    setSearchAI({ run });
    expect((await search('account:a')).semantic).toBe(true);
    expect((await search('account:b')).semantic).toBe(true);
    expect((await search('account:c')).fallbackReason).toBe('semantic_quota_exhausted');
    // One document a day: the other waits for the next tick, unleased, not five minutes.
    expect(await indexEmbeddings(db)).toBe(1);
    const pending = await db.execute<{ lease: string | null; due: boolean }>(sql`select lease,
      next_attempt_at <= now() as due from search_documents where embedding_status = 'pending'`);
    expect(pending.rows).toEqual([{ lease: null, due: true }]);
    expect(await indexEmbeddings(db)).toBe(0);
    expect(run).toHaveBeenCalledTimes(3);
    expect(await days()).toMatchObject({ 'site:query': 2, 'site:document': 1 });
  });

  it('holds across connections: parallel admissions never pass a limit', async () => {
    vi.stubEnv('SEARCH_SITE_DAILY_QUERY_ATTEMPTS', '5');
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => admitInference({ kind: 'query', identity: `ip:${i}`, tokens: 3 }, db)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(results.filter((r) => !r.ok).map((r) => !r.ok && r.reason)).toEqual(Array(7).fill('site_daily'));
    expect((await days())['site:query']).toBe(5);
    expect(await spent()).toBe(15);
  });

  it('allows the site’s calls at once, whoever makes them', async () => {
    vi.stubEnv('SEARCH_SITE_CONCURRENCY', '1');
    await embeddedMarket();
    const trader = await makeTrader('writer');
    await makeMarket(trader.id, 'square', 'square');
    await indexSearchDocuments(db);
    const gate = deferred();
    const run = vi.fn<Run>(async () => {
      await gate.promise;
      return { data: [vec(1)] };
    });
    setSearchAI({ run });
    const first = search('account:a');
    await until(() => run.mock.calls.length === 1);
    expect((await search('account:b')).fallbackReason).toBe('semantic_quota_exhausted');
    expect(await indexEmbeddings(db)).toBe(0);
    gate.resolve();
    expect((await first).semantic).toBe(true);
    expect((await search('account:b')).semantic).toBe(true);
    expect(await indexEmbeddings(db)).toBe(1);
  });
});

describe('F-26-AC3: inputs are cut to the token bounds before inference', () => {
  it('cuts a query to 256 and a document to 4,096 estimated tokens, and charges what was sent', async () => {
    await embeddedMarket();
    const run = answering();
    setSearchAI({ run });
    const query = 'prime ' + '7'.repeat(400);
    expect((await embedQuery(query, 'account:a', db)).vector).not.toBeNull();
    const sent = (run.mock.calls[0][1].queries as string[])[0];
    expect(estimateTokens(sent)).toBe(QUERY_MAX_TOKENS);
    expect(query.startsWith(sent)).toBe(true);

    const trader = await makeTrader('writer');
    const long = await makeMarket(trader.id, 'long', 'Long');
    await db
      .update(challenges)
      .set({ description: '1'.repeat(13_000) })
      .where(eq(challenges.id, long.challenge.id));
    await indexSearchDocuments(db);
    expect(await indexEmbeddings(db)).toBe(1);
    const document = (run.mock.calls[1][1].documents as string[])[0];
    expect(estimateTokens(document)).toBeLessThanOrEqual(DOCUMENT_MAX_TOKENS);
    expect(estimateTokens(document)).toBeGreaterThan(DOCUMENT_MAX_TOKENS - 2);
    expect(await spent()).toBe(QUERY_MAX_TOKENS + estimateTokens(document));
  });
});

describe('F-26-AC4: the monthly budget', () => {
  it('tells operators once at half, stops backfills at 80% and all inference at 100%', async () => {
    const budget = budgetTokens(searchQuotas());
    expect(budget).toBe(250_000_000); // $3 at $0.012 per million tokens
    const market = await embeddedMarket();
    const run = answering();
    setSearchAI({ run });
    const alarms = new MemoryAlarms();

    await setSpent(budget / 2 - 1);
    expect(await warnOfSearchSpend(alarms, db)).toBe(false);
    expect((await search('account:a')).semantic).toBe(true);
    expect(await warnOfSearchSpend(alarms, db)).toBe(true);
    expect(await warnOfSearchSpend(alarms, db)).toBe(false);
    expect(alarms.raised.map((a) => a.kind)).toEqual(['search_budget_half_spent']);

    // Backfills stop at 80%; searches go on.
    await setSpent(budget * 0.8);
    await db.execute(sql`update search_documents set embedding = null, embedding_status = 'pending'
      where challenge_id = ${market.challenge.id}`);
    const calls = run.mock.calls.length;
    expect(await indexEmbeddings(db)).toBe(0);
    expect(run).toHaveBeenCalledTimes(calls);
    await db.execute(sql`update search_documents set embedding = ${JSON.stringify(vec(1))}::halfvec,
      embedding_status = 'ready'`);
    expect((await search('account:a')).semantic).toBe(true);

    // Everything stops at 100%, and search answers by keywords.
    await setSpent(budget);
    const capped = await search('account:a');
    expect(capped).toMatchObject({ semantic: false, searchMode: 'bm25', fallbackReason: 'semantic_budget_exhausted' });
    expect(capped.items).toHaveLength(1);
    expect(alarms.raised).toHaveLength(1);
  });

  it('keeps the alarm until it reaches someone, and reads the budget from the environment', async () => {
    vi.stubEnv('SEARCH_MONTHLY_BUDGET_USD', '0.6');
    const budget = budgetTokens(searchQuotas());
    expect(budget).toBe(50_000_000);
    await setSpent(budget / 2);
    const failing = { raise: vi.fn(async () => Promise.reject(new Error('no mail went out'))) };
    await expect(warnOfSearchSpend(failing, db)).rejects.toThrow();
    const alarms = new MemoryAlarms();
    expect(await warnOfSearchSpend(alarms, db)).toBe(true);
    expect(alarms.raised[0].message).toContain('$0.6');
  });
});

describe('F-26-AC5: with quotas to spare, search by meaning is as before', () => {
  it('embeds the query once, ranks by meaning, and gives its slot back', async () => {
    const market = await embeddedMarket();
    const run = answering();
    setSearchAI({ run });
    const q = { q: 'numbers about primes', search: 'hybrid' as const, searchIdentity: 'account:a', limit: 10 };
    const page = await listMarkets(q, db);
    expect(page).toMatchObject({ semantic: true, searchMode: 'hybrid' });
    expect(page.fallbackReason).toBeUndefined();
    expect(page.items.map((i) => i.id)).toEqual([market.marketId]);
    expect(run.mock.calls[0][1].queries).toEqual(['numbers about primes']);
    // From the isolate's cache: no call, no attempt.
    expect((await listMarkets(q, db)).semantic).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await days()).toEqual({ 'identity:account:a': 1, 'site:query': 1 });
    expect(await spent()).toBe(estimateTokens('numbers about primes'));
    expect((await db.execute(sql`select 1 from search_inference_slots`)).rows).toHaveLength(0);
  });
});
