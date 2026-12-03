import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { getDb } from '@/db';
import type { Db } from './ledger';
import { documentText, SEARCH_VERSION, termCounts, type SearchDocument } from '@/lib/search-ranking';
import { searchAIAvailable } from './embeddings';
import { embedDocument } from './search-quota';

/** Rebuild a bounded batch of dirty lexical documents. AI is never called in a transaction. */
export async function indexSearchDocuments(database: Db = getDb(), limit = 100): Promise<number> {
  await database.execute(sql`insert into search_dirty (challenge_id)
    select challenge_id from search_documents where version <> ${SEARCH_VERSION} limit ${limit}
    on conflict (challenge_id) do nothing`);
  return database.transaction(async (tx) => {
    const dirty = await tx.execute<
      SearchDocument & { challenge_id: string; slug: string } & Record<string, unknown>
    >(sql`
      select q.challenge_id, c.slug, c.title, c.description, c.statement, c.params
      from search_dirty q join challenges c on c.id = q.challenge_id
      order by q.changed_at, q.challenge_id limit ${limit} for update of q skip locked`);
    if (!dirty.rows.length) return 0;
    const documents = dirty.rows.map((c) => {
      const document = documentText(c);
      const names = [c.slug, c.title, ...Object.values(c.params).filter((v): v is string => typeof v === 'string')]
        .filter((v) => v.length <= 512)
        .map((v) => v.toLowerCase());
      const terms = termCounts(document);
      return {
        challenge_id: c.challenge_id,
        version: SEARCH_VERSION,
        content_hash: createHash('sha256').update(SEARCH_VERSION).update('\0').update(document).digest('hex'),
        document,
        names,
        terms,
        length: Object.values(terms).reduce((a, b) => a + b, 0),
        embedding_status: document.length > 14000 ? 'oversized' : 'pending',
      };
    });
    const ids = sql`array[${sql.join(
      documents.map((d) => sql`${d.challenge_id}::uuid`),
      sql`, `,
    )}]`;
    await tx.execute(sql`insert into search_documents
      (challenge_id, version, content_hash, document, names, terms, length, embedding_status)
      select challenge_id, version, content_hash, document, names, terms, length, embedding_status
      from jsonb_to_recordset(${JSON.stringify(documents)}::jsonb) as d(
        challenge_id uuid, version text, content_hash text, document text, names text[], terms jsonb, length integer, embedding_status text)
      on conflict (challenge_id) do update set
        version = excluded.version, content_hash = excluded.content_hash, document = excluded.document,
        names = excluded.names, terms = excluded.terms, length = excluded.length,
        embedding = case when search_documents.content_hash = excluded.content_hash and search_documents.version = excluded.version then search_documents.embedding else null end,
        embedding_status = case when search_documents.content_hash = excluded.content_hash and search_documents.version = excluded.version then search_documents.embedding_status else excluded.embedding_status end,
        next_attempt_at = now(), lease = null`);
    await tx.execute(sql`delete from search_terms where challenge_id = any(${ids})`);
    await tx.execute(sql`insert into search_terms (term, challenge_id, frequency)
      select t.key, d.challenge_id, t.value::integer from search_documents d
      cross join lateral jsonb_each_text(d.terms) t where d.challenge_id = any(${ids})`);
    await tx.execute(sql`delete from search_dirty where challenge_id = any(${ids})`);
    return documents.length;
  });
}

/**
 * Claim before calling AI, then compare lease + content hash when publishing. Each call is admitted against the
 * site-wide document quota and 80% of the monthly budget (`search-quota.ts`); a refusal ends the batch.
 */
export async function indexEmbeddings(database: Db = getDb(), limit = 10): Promise<number> {
  if (!searchAIAvailable()) return 0;
  const { rows } = await database.execute<{
    challenge_id: string;
    content_hash: string;
    document: string;
    lease: string;
  }>(sql`
    update search_documents set next_attempt_at = now() + interval '5 minutes', lease = gen_random_uuid()
    where challenge_id in (select challenge_id from search_documents
      where version = ${SEARCH_VERSION} and embedding_status = 'pending' and next_attempt_at <= now()
      and exists (select 1 from markets where markets.challenge_id = search_documents.challenge_id)
      order by next_attempt_at, challenge_id limit ${limit} for update skip locked)
    returning challenge_id, content_hash, document, lease`);
  let done = 0;
  for (const [i, row] of rows.entries()) {
    try {
      const embedded = await embedDocument(row.document, database);
      if (!embedded.ok) {
        // A quota or the budget is used up: the rest waits for the next tick, not five minutes.
        const left = rows.slice(i);
        await database.execute(sql`update search_documents set next_attempt_at = now(), lease = null
          where (challenge_id, lease) in (select * from unnest(
            array[${sql.join(
              left.map((r) => sql`${r.challenge_id}::uuid`),
              sql`, `,
            )}], array[${sql.join(
              left.map((r) => sql`${r.lease}::uuid`),
              sql`, `,
            )}]))`);
        break;
      }
      const vector = embedded.vector;
      const result =
        await database.execute(sql`update search_documents set embedding = ${JSON.stringify(vector)}::halfvec,
        embedding_status = 'ready' where challenge_id = ${row.challenge_id}
        and content_hash = ${row.content_hash} and lease = ${row.lease}::uuid`);
      done += result.rowCount ?? 0;
    } catch {
      console.warn('[search indexing] embedding failed; retry in five minutes');
    }
  }
  return done;
}

/** Model/template upgrades and a one-off backfill. Same content is cheap to recheck. */
export async function queueSearchBackfill(database: Db = getDb()): Promise<void> {
  await database.execute(sql`insert into search_dirty (challenge_id)
    select id from challenges on conflict (challenge_id) do nothing`);
}
