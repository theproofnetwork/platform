import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { challenges, type Challenge, type Verifier } from '@/db/schema';
import { parametersOf, valueOf } from '@/lib/contract/parameters';
import { blobUrl, excerptDeclaration, rawSourceUrl, type Statement } from '@/lib/statement';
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
 * built or run, and stored on the challenge: the commit is pinned, so it never
 * changes. A failed fetch is not stored and is tried again on the next view.
 */
export async function challengeStatement(
  challenge: Challenge,
  verifier: Pick<Verifier, 'manifest'>,
  options: { db?: Db; fetch?: typeof fetch } = {},
): Promise<Statement | null> {
  const database = options.db ?? getDb();
  const { fields } = parametersOf(verifier).challenge;
  const moduleName = valueOf(fields, 'lean_module', challenge.params);
  const theorem = valueOf(fields, 'lean_name', challenge.params);
  const { repoUrl, commit } = challenge;
  if (!moduleName || !theorem || !repoUrl || !commit) return null;
  const git = { repoUrl, commit };
  const raw = rawSourceUrl(git, moduleName);
  if (!raw) return null;

  let source = challenge.source;
  if (source === null) {
    source = await fetchSource(raw, options.fetch ?? fetch);
    if (source === null) return null;
    await database.update(challenges).set({ source }).where(eq(challenges.id, challenge.id));
  }

  const excerpt = excerptDeclaration(source, theorem);
  const url = blobUrl(git, moduleName, { start: excerpt.startLine, end: excerpt.endLine });
  return url ? { ...excerpt, url, module: moduleName, commit } : null;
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
