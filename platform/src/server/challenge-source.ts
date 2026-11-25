import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { getDb } from '@/db';
import { challenges, type Challenge } from '@/db/schema';
import { blobUrl, excerptDeclaration, fullStatement, rawSourceUrl, type Statement } from '@/lib/statement';
import type { Db } from './ledger';

/** A module file larger than this is cut; only the excerpt is ever shown. */
const MAX_SOURCE_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 4_000;

/**
 * The challenge's statement as Lean source, for the market page: the
 * theorem's declaration from the module file at the pinned commit, with a
 * link to it on GitHub. Null when the repository isn't on GitHub or the file
 * can't be fetched (a private repository, GitHub down); the page then shows
 * only the names.
 *
 * The file is fetched as plain text from raw.githubusercontent.com, never
 * built or run, and stored on the challenge with the declaration it searches
 * by (`statement`): the commit is pinned, so it never changes. A failed fetch
 * is not stored and is tried again on the next view.
 */
export async function challengeStatement(
  challenge: Challenge,
  options: { db?: Db; fetch?: typeof fetch } = {},
): Promise<Statement | null> {
  const database = options.db ?? getDb();
  const raw = rawSourceUrl(challenge, challenge.module);
  if (!raw) return null;

  let source = challenge.source;
  if (source === null) {
    source = await fetchSource(raw, options.fetch ?? fetch);
    if (source === null) return null;
    await database
      .update(challenges)
      .set({ source, statement: fullStatement(source, challenge.theorem) })
      .where(eq(challenges.id, challenge.id));
  } else if (challenge.statement === null) {
    // Kept from before statements were (migration 0005): filled the first time it can be.
    const statement = fullStatement(source, challenge.theorem);
    if (statement !== null) await database.update(challenges).set({ statement }).where(eq(challenges.id, challenge.id));
  }

  const excerpt = excerptDeclaration(source, challenge.theorem);
  const url = blobUrl(challenge, challenge.module, { start: excerpt.startLine, end: excerpt.endLine });
  return url ? { ...excerpt, url, module: challenge.module, commit: challenge.commit } : null;
}

/**
 * The statement of every challenge without one (`challenges.statement`, issue
 * #18), as the market page would fill it: from the kept module file, or by
 * fetching it. For the challenges from before migration 0005. Returns how many
 * have one now; the rest have no file to read, or a file that doesn't declare
 * the theorem.
 */
export async function fillStatements(options: { db?: Db; fetch?: typeof fetch; batch?: number } = {}): Promise<number> {
  const database = options.db ?? getDb();
  const batch = options.batch ?? 100;
  let filled = 0;
  // A batch at a time, by id: a challenge's source can be half a megabyte.
  for (let after: string | null = null; ;) {
    const missing = await database
      .select()
      .from(challenges)
      .where(and(isNull(challenges.statement), after ? gt(challenges.id, after) : undefined))
      .orderBy(asc(challenges.id))
      .limit(batch);
    for (const challenge of missing) {
      const statement = await challengeStatement(challenge, { db: database, fetch: options.fetch });
      if (statement?.found) filled += 1;
    }
    if (missing.length < batch) return filled;
    after = missing[missing.length - 1].id;
  }
}

async function fetchSource(url: string, fetcher: typeof fetch): Promise<string | null> {
  try {
    const response = await fetcher(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: 'text/plain' },
    });
    if (!response.ok || !response.body) return null;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < MAX_SOURCE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    await reader.cancel().catch(() => {});
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    // A file cut mid-character decodes with a replacement character at the end; only the excerpt is shown.
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, MAX_SOURCE_BYTES));
    // Postgres text can't hold NUL; a Lean file never has one.
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}
