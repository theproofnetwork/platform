import 'dotenv/config';
import { getDb, getPool } from '@/db';
import { indexSearchDocuments, queueSearchBackfill } from '@/server/search-index';

/** Lexical backfill only. No inference calls, source fetches, or verification work. */
try {
  const db = getDb();
  await queueSearchBackfill(db);
  let total = 0;
  for (;;) {
    const n = await indexSearchDocuments(db, 500);
    total += n;
    if (!n) break;
  }
  console.log(`BM25 documents indexed: ${total}. Embeddings are handled by the opt-in Worker cron.`);
} finally {
  await getPool().end();
}
