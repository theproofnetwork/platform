import { sql } from 'drizzle-orm';
import { getDb } from '@/db';
import type { Db } from './ledger';
import type { Alarms } from './verification/alarms';
import { cachedQueryEmbedding, embed, queryEmbedding, searchAIUsable } from './embeddings';

/**
 * Shared, atomic quotas on paid search inference (#26). Every call to the embedding model is admitted here first,
 * in one Postgres transaction under one advisory lock, so every Worker instance sees the same counts:
 *
 * - per identity (an account, or the IP when signed out): attempts per UTC day and calls at once;
 * - site-wide: query and document attempts per UTC day, and calls at once;
 * - the month's estimated spend against a budget: document embeddings (the cron's backfill) stop at 80%, everything
 *   at 100%, and operators are told once at 50% (`warnOfSearchSpend`).
 *
 * A refusal is never an error: search answers by BM25/keywords and says so (`semantic: false`). An attempt counts
 * when it is admitted, whether or not the model then answers. A query vector already in the isolate's cache costs
 * nothing and is not counted.
 */

/** Workers AI's price for `@cf/qwen/qwen3-embedding-0.6b`: $0.012 per million input tokens, in millionths of a dollar. */
export const EMBEDDING_MICRO_USD_PER_MILLION_TOKENS = 12_000;
/** At most this many (estimated) tokens of a query are embedded; the rest is cut off. */
export const QUERY_MAX_TOKENS = 256;
/** And of a document. */
export const DOCUMENT_MAX_TOKENS = 4096;
/** A slot not released by then (a crashed request) no longer counts. Far above the model's 4 s timeout. */
const SLOT_SECONDS = 30;
/** Of the budget: document backfills stop here. */
const DOCUMENT_SHARE = 0.8;

/**
 * Tokens, estimated from characters without the tokenizer, meant to be at or above the real count: a digit or a
 * non-ASCII character (`∀`, `ℕ`, `≤`) is one token, as Qwen's tokenizer splits numbers into digits; other ASCII is
 * a third of one, where English prose averages about four characters a token. Counted in thirds to stay exact.
 */
function thirds(char: string): number {
  const c = char.codePointAt(0)!;
  return c > 0x7f || (c >= 0x30 && c <= 0x39) ? 3 : 1;
}

export function estimateTokens(text: string): number {
  let n = 0;
  for (const char of text) n += thirds(char);
  return Math.ceil(n / 3);
}

/** The longest prefix of `text`, by whole code points, that `estimateTokens` puts at `max` or fewer. */
export function truncateToTokens(text: string, max: number): string {
  let n = 0;
  let end = 0;
  for (const char of text) {
    n += thirds(char);
    if (n > max * 3) return text.slice(0, end);
    end += char.length;
  }
  return text;
}

export interface SearchQuotas {
  identityDaily: number;
  identityConcurrent: number;
  siteDailyQueries: number;
  siteDailyDocuments: number;
  siteConcurrent: number;
  monthlyBudgetUsd: number;
}

/** The defaults are #26's; each can be set in the environment. */
export function searchQuotas(): SearchQuotas {
  const read = (name: string, fallback: number, min: number) => {
    const raw = process.env[name];
    const value = raw === undefined || raw === '' ? fallback : Number(raw);
    if (!Number.isFinite(value) || value < min) throw new Error(`${name} must be a number >= ${min}`);
    return value;
  };
  return {
    identityDaily: Math.floor(read('SEARCH_IDENTITY_DAILY_ATTEMPTS', 1000, 0)),
    identityConcurrent: Math.floor(read('SEARCH_IDENTITY_CONCURRENCY', 2, 0)),
    siteDailyQueries: Math.floor(read('SEARCH_SITE_DAILY_QUERY_ATTEMPTS', 10_000, 0)),
    siteDailyDocuments: Math.floor(read('SEARCH_SITE_DAILY_DOCUMENT_ATTEMPTS', 1000, 0)),
    siteConcurrent: Math.floor(read('SEARCH_SITE_CONCURRENCY', 16, 0)),
    monthlyBudgetUsd: read('SEARCH_MONTHLY_BUDGET_USD', 3, 0),
  };
}

/** The monthly budget in tokens. */
export function budgetTokens(quotas: SearchQuotas): number {
  return Math.floor(
    (Math.round(quotas.monthlyBudgetUsd * 1_000_000) * 1_000_000) / EMBEDDING_MICRO_USD_PER_MILLION_TOKENS,
  );
}

export type InferenceKind = 'query' | 'document';
export type Refusal = 'identity_daily' | 'identity_concurrency' | 'site_daily' | 'site_concurrency' | 'budget';
export type Admission = { ok: true; slot: string } | { ok: false; reason: Refusal };

const today = sql`(now() at time zone 'utc')::date`;
const thisMonth = sql`to_char(now() at time zone 'utc', 'YYYY-MM')`;

/**
 * Take one attempt for `tokens` estimated tokens, and a slot that `releaseInference` gives back. Documents have no
 * identity: only the site-wide limits and the budget apply to them.
 */
export async function admitInference(
  input: { kind: InferenceKind; identity?: string; tokens: number },
  database: Db = getDb(),
  quotas: SearchQuotas = searchQuotas(),
): Promise<Admission> {
  const identity = input.kind === 'query' ? `identity:${input.identity ?? 'unattributed'}` : null;
  const site = `site:${input.kind}`;
  const budget = budgetTokens(quotas);
  const ceiling = input.kind === 'document' ? Math.floor(budget * DOCUMENT_SHARE) : budget;
  return database.transaction(async (tx) => {
    // One lock for all of it: a check and its write can't interleave with another instance's.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('search-inference', 0))`);
    const { rows } = await tx.execute<{
      identity_day: number;
      site_day: number;
      identity_slots: number;
      site_slots: number;
      spent: number;
    }>(sql`select
      coalesce((select attempts from search_inference_days where key = ${identity ?? ''} and day = ${today}), 0)::int as identity_day,
      coalesce((select attempts from search_inference_days where key = ${site} and day = ${today}), 0)::int as site_day,
      (select count(*) from search_inference_slots where identity = ${identity ?? ''} and expires_at > now())::int as identity_slots,
      (select count(*) from search_inference_slots where expires_at > now())::int as site_slots,
      coalesce((select tokens from search_inference_spend where month = ${thisMonth}), 0)::float8 as spent`);
    const now = rows[0];
    const siteDaily = input.kind === 'query' ? quotas.siteDailyQueries : quotas.siteDailyDocuments;
    let reason: Refusal | null = null;
    if (identity && now.identity_slots >= quotas.identityConcurrent) reason = 'identity_concurrency';
    else if (identity && now.identity_day >= quotas.identityDaily) reason = 'identity_daily';
    else if (now.site_slots >= quotas.siteConcurrent) reason = 'site_concurrency';
    else if (now.site_day >= siteDaily) reason = 'site_daily';
    else if (now.spent + input.tokens > ceiling) reason = 'budget';
    if (reason) return { ok: false, reason } as const;
    const keys = identity ? [identity, site] : [site];
    const { rows: slot } = await tx.execute<{ id: string }>(sql`
      with days as (
        insert into search_inference_days (key, day, attempts)
        select key, ${today}, 1 from unnest(array[${sql.join(
          keys.map((k) => sql`${k}`),
          sql`, `,
        )}]::text[]) key
        on conflict (key, day) do update set attempts = search_inference_days.attempts + 1
      ), spend as (
        insert into search_inference_spend (month, tokens) values (${thisMonth}, ${input.tokens})
        on conflict (month) do update set tokens = search_inference_spend.tokens + excluded.tokens
      ), expired as (
        delete from search_inference_slots where expires_at <= now()
      )
      insert into search_inference_slots (identity, expires_at)
      values (${identity}, now() + make_interval(secs => ${SLOT_SECONDS}))
      returning id`);
    return { ok: true, slot: slot[0].id } as const;
  });
}

export async function releaseInference(slot: string, database: Db = getDb()): Promise<void> {
  await database.execute(sql`delete from search_inference_slots where id = ${slot}::uuid`);
}

/** Run `call` if admitted, holding a slot until it ends. */
export async function withInference<T>(
  input: { kind: InferenceKind; identity?: string; tokens: number },
  call: () => Promise<T>,
  database: Db = getDb(),
): Promise<{ ok: true; value: T } | { ok: false; reason: Refusal }> {
  const admitted = await admitInference(input, database);
  if (!admitted.ok) return admitted;
  try {
    return { ok: true, value: await call() };
  } finally {
    // A slot not given back runs out on its own.
    await releaseInference(admitted.slot, database).catch(() => {});
  }
}

/** Why a search answered without meaning, in the API's `fallbackReason`. */
export function refusalReason(reason: Refusal): string {
  return reason === 'budget' ? 'semantic_budget_exhausted' : 'semantic_quota_exhausted';
}

/** A query's vector: from the isolate's cache, else from the model if the quotas admit it. */
export async function embedQuery(
  text: string,
  identity: string | undefined,
  database: Db = getDb(),
): Promise<{ vector: number[] } | { vector: null; reason: string }> {
  const input = truncateToTokens(text, QUERY_MAX_TOKENS);
  const cached = cachedQueryEmbedding(input);
  if (cached) return { vector: cached };
  if (!searchAIUsable()) return { vector: null, reason: 'embedding_service_unavailable' };
  const result = await withInference(
    { kind: 'query', identity, tokens: estimateTokens(input) },
    () => queryEmbedding(input),
    database,
  );
  if (!result.ok) return { vector: null, reason: refusalReason(result.reason) };
  return result.value ? { vector: result.value } : { vector: null, reason: 'embedding_service_unavailable' };
}

/** A document's vector, or why there is none. A refusal is not a failure of the document. */
export async function embedDocument(
  text: string,
  database: Db = getDb(),
): Promise<{ ok: true; vector: number[] } | { ok: false; reason: Refusal }> {
  const input = truncateToTokens(text, DOCUMENT_MAX_TOKENS);
  const result = await withInference({ kind: 'document', tokens: estimateTokens(input) }, () => embed(input), database);
  return result.ok ? { ok: true, vector: result.value } : result;
}

/** Tells operators once a month that half of the search budget is spent. Not told (a mail failed): tried again. */
export async function warnOfSearchSpend(
  alarms: Alarms,
  database: Db = getDb(),
  quotas: SearchQuotas = searchQuotas(),
): Promise<boolean> {
  return database.transaction(async (tx) => {
    const { rows } = await tx.execute<{ tokens: number }>(sql`update search_inference_spend set alarmed_at = now()
      where month = ${thisMonth} and alarmed_at is null and tokens >= ${budgetTokens(quotas) / 2}
      returning tokens::float8 as tokens`);
    if (!rows.length) return false;
    const usd = (rows[0].tokens * EMBEDDING_MICRO_USD_PER_MILLION_TOKENS) / 1e12;
    await alarms.raise(
      {
        kind: 'search_budget_half_spent',
        message: `Half of this month’s search inference budget ($${quotas.monthlyBudgetUsd}) is spent: about $${usd.toFixed(2)}.\nDocument embeddings stop at 80%, all search inference at 100%; search then answers by keywords.`,
      },
      { mustDeliver: true },
    );
    return true;
  });
}

/** Past days' counts and finished slots: bookkeeping no limit reads any more. */
export async function pruneSearchQuotas(database: Db = getDb()): Promise<void> {
  await database.execute(sql`delete from search_inference_days where day < ${today} - 1`);
  await database.execute(sql`delete from search_inference_slots where expires_at <= now()`);
}
