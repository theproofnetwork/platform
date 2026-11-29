import { and, asc, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { getDb } from '@/db';
import { challenges, markets, problems, verifiers, type Challenge, type Verifier } from '@/db/schema';
import { parametersOf, valueOf } from '@/lib/contract/parameters';
import { UUID } from '@/lib/paths';
import { savedSourcePath } from '@/lib/source-view';
import { blobUrl, excerptDeclaration, fullStatement, lineCount, modulePath, type Statement } from '@/lib/statement';
import type { Db } from './ledger';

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
    // Kept from before statements were (migration 0013): filled the first time it can be.
    const statement = fullStatement(source, theorem);
    if (statement !== null) await database.update(challenges).set({ statement }).where(eq(challenges.id, challenge.id));
  }

  const excerpt = excerptDeclaration(source, theorem);
  const url = blobUrl(git, moduleName, { start: excerpt.startLine, end: excerpt.endLine });
  // The repository's lines as its snapshot counted them (#78), else the module file's, as before.
  const totalLines = challenge.sourceLines ?? lineCount(source);
  const copiedAt = challenge.createdAt.toISOString();
  // "View full source" opens the saved copy, at the excerpt; GitHub's is only the original.
  const sourcePage = `${savedSourcePath(challenge.id)}#L${excerpt.startLine}`;
  return {
    ...excerpt,
    url,
    module: moduleName,
    commit,
    totalLines,
    copiedAt,
    bundleSha256: challenge.bundleSha256,
    sourcePage,
  };
}

/** The kept module file is cut here (`LIMITS.maxKeptFileBytes` in `snapshots/git.ts`, `inspect.pl`). */
export const MAX_KEPT_BYTES = 512 * 1024;

/**
 * What a challenge's saved-source page shows (#148): the module file its snapshot kept (`challenges.source`), the
 * lines of the theorem's declaration in it, where and when the copy was taken, and the original on GitHub. `source`
 * is null when no file was kept; nothing is fetched to make up for it.
 */
export async function savedChallengeSource(id: string, database: Db = getDb()) {
  if (!UUID.test(id)) return null;
  const [row] = await database
    .select({ challenge: challenges, verifier: verifiers })
    .from(challenges)
    .innerJoin(verifiers, eq(verifiers.id, challenges.verifierId))
    .where(eq(challenges.id, id));
  if (!row) return null;
  const { challenge, verifier } = row;
  const { fields } = parametersOf(verifier).challenge;
  const moduleName = valueOf(fields, 'lean_module', challenge.params);
  const theorem = valueOf(fields, 'lean_name', challenge.params);
  const { repoUrl, commit, source } = challenge;
  const git = repoUrl && commit ? { repoUrl, commit } : null;
  const declaration = source && theorem ? excerptDeclaration(source, theorem, Number.POSITIVE_INFINITY) : null;
  const [problem] = await database
    .select({ number: problems.number, slug: problems.slug, title: problems.title })
    .from(markets)
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(eq(markets.challengeId, challenge.id))
    .limit(1);
  return {
    id: challenge.id,
    title: challenge.title,
    git,
    takenAt: challenge.createdAt.toISOString(),
    bundleSha256: challenge.bundleSha256,
    module: moduleName,
    path: moduleName ? modulePath(moduleName) : null,
    source,
    /** The theorem's declaration, 1-based and inclusive; null when the file doesn't declare it. */
    theoremLines: declaration?.found ? { start: declaration.startLine, end: declaration.endLine } : null,
    /** The kept file was cut at `MAX_KEPT_BYTES`. */
    cut: source !== null && new TextEncoder().encode(source).length >= MAX_KEPT_BYTES - 3,
    /** The module's original, or the repository's at the commit. */
    originalUrl: git ? ((moduleName && blobUrl(git, moduleName)) ?? `${git.repoUrl}/tree/${git.commit}`) : null,
    problem: problem ?? null,
  };
}

export type SavedChallengeSource = NonNullable<Awaited<ReturnType<typeof savedChallengeSource>>>;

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
