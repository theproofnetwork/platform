import { sql, type SQL } from 'drizzle-orm';
import { getDb } from '@/db';
import type { Db } from './ledger';
import {
  BM25_B,
  BM25_K1,
  CANDIDATES,
  RRF_K,
  SEARCH_VERSION,
  searchTokens,
  type SearchMode,
} from '@/lib/search-ranking';

/** Candidate IDs before relational filters; includes exact names even without token overlap. */
export function lexicalCandidateIds(text: string): SQL {
  const tokens = [...new Set(searchTokens(text))];
  const terms = tokens.length
    ? sql`array[${sql.join(
        tokens.map((t) => sql`${t}`),
        sql`, `,
      )}]::text[]`
    : sql`array[]::text[]`;
  return sql`select challenge_id from search_terms where term = any(${terms})
    union select challenge_id from search_documents where names @> array[lower(${text})]::text[]`;
}

export interface RankedChallenge {
  id: string;
  score: number;
  lexical: number | null;
  distance: number | null;
}
/** The same SQL serves production and the benchmark. Eligible IDs are supplied BEFORE either top-k.
 * Exact cosine search initially; no ANN filter loss and no unmeasured HNSW tuning.
 */
export async function retrieveChallenges(
  input: { text: string; mode: Exclude<SearchMode, 'keyword'>; vector?: number[] | null; eligible: SQL },
  database: Db = getDb(),
): Promise<RankedChallenge[]> {
  const tokens = [...new Set(searchTokens(input.text))];
  const terms = tokens.length
    ? sql`array[${sql.join(
        tokens.map((t) => sql`${t}`),
        sql`, `,
      )}]::text[]`
    : sql`array[]::text[]`;
  const dense = input.mode !== 'bm25' && input.vector;
  const lexical = input.mode !== 'embedding' || !dense;
  const result = await database.execute<RankedChallenge & Record<string, unknown>>(sql`
    with eligible as materialized (${input.eligible}),
    corpus as (select count(*)::float8 as n, avg(length)::float8 as average from search_documents where version = ${SEARCH_VERSION}),
    df as (select t.term, count(*)::float8 as n from search_terms t
      join search_documents d on d.challenge_id = t.challenge_id and d.version = ${SEARCH_VERSION}
      where t.term = any(${terms}) group by t.term),
    lexical_scores as (
      select t.challenge_id as id,
        sum(ln(1 + (corpus.n - df.n + 0.5) / (df.n + 0.5)) *
          (t.frequency::float8 * ${BM25_K1 + 1}::float8) /
          (t.frequency::float8 + ${BM25_K1}::float8 * (${1 - BM25_B}::float8 + ${BM25_B}::float8 * d.length / nullif(corpus.average, 0))))::float8 as score
      from search_terms t join df on df.term = t.term
      join search_documents d on d.challenge_id = t.challenge_id and d.version = ${SEARCH_VERSION}
      join eligible e on e.id = t.challenge_id cross join corpus
      where ${!!lexical} and t.term = any(${terms}) group by t.challenge_id
    ), l as (
      select id, score, row_number() over (order by score desc, id) as rank
      from lexical_scores order by score desc, id limit ${CANDIDATES}
    ), v as (
      ${
        dense
          ? sql`select d.challenge_id as id, d.embedding <=> ${JSON.stringify(input.vector)}::halfvec as distance,
        row_number() over (order by d.embedding <=> ${JSON.stringify(input.vector)}::halfvec, d.challenge_id) as rank
        from search_documents d join eligible e on e.id = d.challenge_id
        where d.version = ${SEARCH_VERSION} and d.embedding is not null
        order by distance, d.challenge_id limit ${CANDIDATES}`
          : sql`select null::uuid as id, null::float8 as distance, null::bigint as rank where false`
      }
    ), exact as (
      select d.challenge_id as id from search_documents d join eligible e on e.id = d.challenge_id
      where d.version = ${SEARCH_VERSION} and d.names @> array[lower(${input.text})]::text[]
      order by d.challenge_id limit ${CANDIDATES}
    ), candidates as (select id from l union select id from v union select id from exact)
    select c.id, l.score as lexical, v.distance,
      (${
        input.mode === 'hybrid' && dense
          ? sql`coalesce(1.0 / (${RRF_K} + l.rank), 0) + coalesce(1.0 / (${RRF_K} + v.rank), 0)`
          : dense
            ? sql`1 - coalesce(v.distance, 2)`
            : sql`coalesce(l.score, 0)`
      })::float8 as score
    from candidates c left join l on l.id = c.id left join v on v.id = c.id
    left join exact x on x.id = c.id
    order by (x.id is not null) desc, score desc, c.id`);
  return result.rows;
}
