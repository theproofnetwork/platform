import { and, asc, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { getDb } from '@/db';
import { challenges, verifiers, type Challenge, type Verifier } from '@/db/schema';
import { parametersOf, valueOf } from '@/lib/contract/parameters';
import {
  blobUrl,
  excerptDeclaration,
  fullStatement,
  lineCount,
  modulePath,
  resolveImports,
  type Statement,
  type StatementImport,
} from '@/lib/statement';
import type { Db } from './ledger';
import { loadSaved } from './sources';

/**
 * The challenge's statement as Lean source, for the market page: the
 * theorem's declaration from the module file its snapshot kept at the pinned
 * commit (`challenges.source`), with a link to the original on GitHub. Null
 * when no file was kept (a challenge from before snapshots, or a module that
 * isn't a file there); the page then shows only the names and says the source
 * isn't stored.
 *
 * Nothing is fetched from GitHub when a page is viewed (#148): what a page
 * shows as the statement is always from qedmarket's own copy, never from a
 * repository that may have changed or gone since.
 */
export async function challengeStatement(
  challenge: Challenge,
  verifier: Pick<Verifier, 'manifest'>,
  options: { db?: Db } = {},
): Promise<Statement | null> {
  if (verifier.manifest.presentation?.challenge?.statement) return null;
  const database = options.db ?? getDb();
  const { fields } = parametersOf(verifier).challenge;
  const moduleName = valueOf(fields, 'lean_module', challenge.params);
  const theorem = valueOf(fields, 'lean_name', challenge.params);
  const { repoUrl, commit } = challenge;
  if (!moduleName || !theorem || !repoUrl || !commit) return null;
  const git = { repoUrl, commit };
  const { source } = challenge;
  if (source === null) return null;
  if (challenge.statement === null) {
    // Kept from before statements were (migration 0013): worked out once, `''` if the file doesn't declare it.
    const statement = fullStatement(source, theorem) ?? '';
    await database.update(challenges).set({ statement }).where(eq(challenges.id, challenge.id));
  }

  const excerpt = excerptDeclaration(source, theorem);
  const url = blobUrl(git, moduleName, { start: excerpt.startLine, end: excerpt.endLine });
  // The repository's lines as its snapshot counted them (#78), else the module file's, as before.
  const totalLines = challenge.sourceLines ?? lineCount(source);
  // The two are different numbers under one link, so the page says which it shows (#385).
  const linesOf = challenge.sourceLines === null ? 'module' : 'repository';
  const copiedAt = challenge.createdAt.toISOString();
  // The file explorer of the saved copy opens it there (#148); GitHub's is only the original.
  const filePath = modulePath(moduleName);
  return {
    ...excerpt,
    url,
    module: moduleName,
    commit,
    totalLines,
    linesOf,
    copiedAt,
    bundleSha256: challenge.bundleSha256,
    filePath,
  };
}

/**
 * What the challenge's module imports, each with its file in the saved copy when the copy holds it (#227), so the
 * statement box can link the definitions the theorem is stated with. Read from the module file the snapshot kept
 * (`challenges.source`), like the statement; whether a module is "in" the copy comes from the copy's own file tree
 * (`loadSaved`), never from GitHub. Only an exact `Foo/Bar.lean` counts, so Mathlib and Lean, which the copy
 * doesn't hold, stay plain. A copy that can't be read just leaves every import plain: the box still shows.
 */
export async function challengeImports(challenge: Challenge, options: { db?: Db } = {}): Promise<StatementImport[]> {
  const { source } = challenge;
  if (source === null) return [];
  let paths: string[] = [];
  try {
    paths = (await loadSaved({ of: 'challenge', row: challenge }, options.db)).files.map((f) => f.path);
  } catch {
    // Plain text, as when the copy has no such file.
  }
  return resolveImports(source, paths);
}

/**
 * The statement of every challenge without one (`challenges.statement`, issue
 * #18), as the problem page would fill it: from the module file its snapshot
 * kept. For the challenges from before migration 0013. Only a challenge whose
 * verifier names a Lean module and theorem has one. Returns how many have one
 * now; the rest have no kept file, or a file that doesn't declare the theorem.
 */
export async function fillStatements(options: { db?: Db; batch?: number } = {}): Promise<number> {
  const database = options.db ?? getDb();
  const batch = options.batch ?? 100;
  let filled = 0;
  // A batch at a time, by id: a challenge's source can be half a megabyte.
  for (let after: string | null = null; ;) {
    const missing = await database
      .select({ challenge: challenges, manifest: verifiers.manifest })
      .from(challenges)
      .innerJoin(verifiers, eq(verifiers.id, challenges.verifierId))
      .where(
        and(isNull(challenges.statement), isNotNull(challenges.source), after ? gt(challenges.id, after) : undefined),
      )
      .orderBy(asc(challenges.id))
      .limit(batch);
    for (const { challenge, manifest } of missing) {
      const statement = await challengeStatement(challenge, { manifest }, { db: database });
      if (statement?.found) filled += 1;
    }
    if (missing.length < batch) return filled;
    after = missing[missing.length - 1].challenge.id;
  }
}
