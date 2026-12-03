import type { Manifest } from '@/lib/contract';
import { randomBytes } from 'node:crypto';
import { and, count, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation, pgConstraint } from '@/db/errors';
import { challenges, verifiers, type Challenge, type Verifier } from '@/db/schema';
import { canonical, ChallengeLocator, type VerifierLocator } from '@/lib/locators';
import { checkValues, parametersOf, valueOf, type Values } from '@/lib/contract/parameters';
import { MAX_MARKDOWN_DEPTH, parseStorable } from '@/lib/markdown-tree';
import { linkedPages } from '@/lib/market-links';
import { slugify } from '@/lib/slug';
import { fullStatement, modulePath } from '@/lib/statement';
import { imagesOf, imagesState, refusedImage, wantImages } from './compute/images';
import { wakeMachines } from './compute/wake';
import { ApiError } from './api/errors';
import * as events from './events';
import type { Db } from './ledger';
import { insertChallengeLinks, linkedProblems } from './links';
import { siteOrigin } from './site';
import { snapshot } from './snapshots';
import { SnapshotError } from './snapshots/errors';
import { generateRepository, storeGenerated, type Generated } from './snapshots/single-file';
import {
  importsProblem,
  mathlibOption,
  moduleProblem,
  packageFiles,
  readLeanFile,
  singleFileOptions,
  type MathlibOption,
} from '@/lib/single-file';

/**
 * Challenges and verifiers: immutable locators with a human name. A new
 * challenge's repository is snapshotted (`snapshots/`): copied as a git bundle,
 * never built or run. Only verifiers interpret it, on the runner (F-003).
 */

/** Insert with a slug made from `wanted`, adding a random suffix while it is taken. */
export async function withFreeSlug<T>(
  wanted: string,
  explicit: boolean,
  insert: (slug: string) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const slug = attempt === 0 ? wanted : `${wanted}-${randomBytes(3).toString('hex')}`;
    try {
      return await insert(slug);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // The row's own key, not the slug: the caller handles a lost race.
      if (pgConstraint(err)?.endsWith('_locator_key')) throw err;
      if (explicit) throw new ApiError(409, 'slug_taken', `the slug "${wanted}" is taken`);
    }
  }
  throw new ApiError(409, 'slug_taken', 'could not find a free slug');
}

export interface CreateChallengeInput {
  title: string;
  description?: string | null;
  verifierId: string;
  locator: ChallengeLocator;
  createdBy: string;
  slug?: string;
  /**
   * One Lean file instead of `locator.git` (#137): the platform writes the package around it, at the module the
   * verifier's `lean_module` field names, on the Mathlib commit given (null: none), and stores it as the snapshot.
   */
  file?: SingleFile | null;
}

export interface SingleFile {
  text: string;
  mathlib: string | null;
}

/** Single-file challenges an account may make per day: each is a snapshot kept for good. */
const FILES_PER_DAY = 20;

/**
 * Store a challenge, or return the existing one with the same locator: a
 * locator names one immutable statement, so it is one challenge. `created`
 * says which.
 *
 * A new one is snapshotted first (F-005, "Snapshots"), so a repository that
 * can't be copied is refused now, with a reason, instead of making a market no
 * run can judge. The module's file is kept from the snapshot to show the
 * statement on the market page, and the theorem's declaration from it is
 * searchable (`statement`). The markets its description links to are
 * recorded with it (`server/links.ts`).
 */
export async function createChallenge(
  input: CreateChallengeInput,
  database: Db = getDb(),
): Promise<{ challenge: Challenge; created: boolean }> {
  // Checked here too, not only by the API: nothing reaches git unchecked.
  const parsed = ChallengeLocator.safeParse(input.locator);
  if (!parsed.success) {
    throw new ApiError(
      400,
      'validation_error',
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  const git = parsed.data.git && canonical(parsed.data.git);
  const [verifier] = await database.select().from(verifiers).where(eq(verifiers.id, input.verifierId));
  if (!verifier) throw new ApiError(404, 'not_found', 'no such verifier');
  const { source, fields } = parametersOf(verifier).challenge;
  const file = input.file ?? null;
  if (file && git) throw new ApiError(400, 'validation_error', 'give a repository or a file, not both');
  if (source === 'required' && !git && !file)
    throw new ApiError(400, 'validation_error', 'git: the verifier needs a repository');
  if (source === 'none' && git) throw new ApiError(400, 'validation_error', 'git: the verifier takes no repository');
  const checked = checkValues(fields, parsed.data.params);
  if ('problem' in checked) throw new ApiError(400, 'validation_error', `params.${checked.problem}`);
  const params = checked.values;
  // The repository the platform writes for a single file, named by its commit as a repository is (#137).
  const generated = file ? await fromFile(file, verifier, params) : null;
  const commit = git?.commit ?? generated?.snapshot.commit ?? null;
  const tree = parseStorable(input.description ?? '');
  if (!tree) {
    throw new ApiError(400, 'validation_error', `a description nests at most ${MAX_MARKDOWN_DEPTH} levels deep`);
  }
  const pages = linkedPages(tree, siteOrigin());
  const existing = async () => {
    const [row] = await database
      .select()
      .from(challenges)
      .where(
        and(
          eq(challenges.verifierId, verifier.id),
          git ? eq(challenges.repoUrl, git.repoUrl) : isNull(challenges.repoUrl),
          commit ? eq(challenges.commit, commit) : isNull(challenges.commit),
          eq(challenges.params, params),
        ),
      );
    return row;
  };
  const found = await existing();
  if (found) return { challenge: found, created: false };

  const moduleName = valueOf(fields, 'lean_module', params);
  const theorem = valueOf(fields, 'lean_name', params);
  const taken = git
    ? await snapshot(git, moduleName ? modulePath(moduleName) : undefined, input.createdBy)
    : generated && (await storeFile(generated, file!, input.createdBy, database));
  try {
    const challenge = await withFreeSlug(input.slug ?? slugify(input.title, 'challenge'), !!input.slug, (slug) =>
      database.transaction(async (tx) => {
        const linked = await linkedProblems(pages, null, tx);
        const [row] = await tx
          .insert(challenges)
          .values({
            slug,
            title: input.title,
            description: input.description ?? null,
            verifierId: verifier.id,
            params,
            repoUrl: git?.repoUrl ?? null,
            commit,
            sha256: taken?.snapshot.sha256 ?? null,
            bundleSha256: taken?.snapshot.bundleSha256 ?? null,
            sourcesSha256: taken?.sources?.sha256 ?? null,
            source: taken?.keptFile ?? null,
            statement: taken?.keptFile && theorem ? (fullStatement(taken.keptFile, theorem) ?? '') : null,
            // The repository's lines, from the snapshot (#78); null from a fetch node from before it.
            sourceLines: taken?.lineCount ?? null,
            createdBy: input.createdBy,
          })
          .returning();
        await insertChallengeLinks(row.id, linked, tx);
        return row;
      }),
    );
    events.log('challenge.created', { accountId: input.createdBy });
    return { challenge, created: true };
  } catch (err) {
    // A concurrent create of the same locator won.
    const raced = isUniqueViolation(err) ? await existing() : undefined;
    if (raced) return { challenge: raced, created: false };
    throw err;
  }
}

/**
 * The repository of a single-file challenge (#137), refused with a reason when the file can't be one: too large,
 * not UTF-8, or importing modules that neither Lean nor the chosen Mathlib has. The file is untrusted: it is only
 * read here for its imports, and written into the repository as it is.
 */
async function fromFile(file: SingleFile, verifier: Verifier, params: Values): Promise<Generated> {
  const { source, fields } = parametersOf(verifier).challenge;
  const options = singleFileOptions({ source, fields, versions: verifier.versions ?? {} });
  if (!options) {
    throw new ApiError(
      422,
      'single_file_unsupported',
      'this verifier takes no challenge from a single file: give a repository',
    );
  }
  let mathlib: MathlibOption | null = null;
  if (file.mathlib !== null) {
    const found = mathlibOption(options.lean, file.mathlib);
    if (!found) {
      const offered = options.mathlib.map((m) => m.commit).join(', ') || 'none';
      throw new ApiError(
        400,
        'validation_error',
        `file.mathlib: this verifier offers no Mathlib ${file.mathlib} for a single file; it offers: ${offered}`,
      );
    }
    mathlib = found;
  }
  const read = readLeanFile(file.text);
  if ('problem' in read) throw new ApiError(422, read.problem.code, read.problem.message);
  const moduleName = valueOf(fields, 'lean_module', params);
  if (!moduleName) throw new ApiError(400, 'validation_error', 'params: a single file needs its module’s name');
  const named = moduleProblem(moduleName, mathlib);
  if (named) throw new ApiError(400, 'validation_error', `params: ${named}`);
  const imports = importsProblem(read.text, mathlib);
  if (imports) throw new ApiError(422, imports.code, imports.message);
  return generateRepository(packageFiles({ module: moduleName, text: read.text, lean: options.lean, mathlib }));
}

/** Stores a new single-file challenge's snapshot, as `snapshot` gives a repository's. */
async function storeFile(generated: Generated, file: SingleFile, accountId: string, database: Db) {
  const [today] = await database
    .select({ n: count() })
    .from(challenges)
    .where(
      and(
        eq(challenges.createdBy, accountId),
        isNull(challenges.repoUrl),
        isNotNull(challenges.commit),
        gt(challenges.createdAt, new Date(Date.now() - 86_400_000)),
      ),
    );
  if (today.n >= FILES_PER_DAY) {
    throw new ApiError(429, 'rate_limited', `at most ${FILES_PER_DAY} challenges from a single file per day`);
  }
  try {
    await storeGenerated(generated);
  } catch (err) {
    if (err instanceof SnapshotError) throw new ApiError(503, err.code, err.message);
    throw err;
  }
  return {
    snapshot: generated.snapshot,
    keptFile: file.text,
    lineCount: generated.lineCount,
    sources: { sha256: generated.sources.sha256 },
  };
}

/** A manifest is stored with each run. */
const MAX_MANIFEST = 200_000;
const MAX_IMAGES = 20;

export interface CreateVerifierInput {
  name: string;
  description?: string | null;
  locator: VerifierLocator;
  manifest: Manifest;
  createdBy: string;
  slug?: string;
  /** Checked and maintained by the platform (issue #77). */
  official?: boolean;
  /** What it checks with at its commit (issue #79), already validated (`VerifierVersions`). */
  versions?: Record<string, string>;
}

/** Register a verifier. Who may, the route checks (`requireAuthor`). */
export async function createVerifier(input: CreateVerifierInput, database: Db = getDb()): Promise<Verifier> {
  const { git, folder, image } = input.locator;
  const images = imagesOf(input.manifest);
  const refused = images.map(refusedImage).find(Boolean);
  if (refused) throw new ApiError(400, 'validation_error', refused);
  if (images.length > MAX_IMAGES || JSON.stringify(input.manifest).length > MAX_MANIFEST) {
    throw new ApiError(400, 'validation_error', `at most ${MAX_IMAGES} images and ${MAX_MANIFEST} characters`);
  }
  try {
    const verifier = await withFreeSlug(input.slug ?? slugify(input.name, 'verifier'), !!input.slug, async (slug) => {
      const [row] = await database
        .insert(verifiers)
        .values({
          slug,
          name: input.name,
          description: input.description ?? null,
          repoUrl: git.repoUrl,
          commit: git.commit,
          sha256: git.sha256,
          folder,
          image,
          manifest: input.manifest,
          createdBy: input.createdBy,
          official: input.official ?? false,
          versions: input.versions ?? {},
        })
        .returning();
      return row;
    });
    await wantImages(database, images);
    wakeMachines();
    events.log('verifier.created', { accountId: input.createdBy });
    if (verifier.official) auditOfficial(verifier, false, input.createdBy);
    return verifier;
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ApiError(409, 'locator_conflict', 'a verifier with this repository and commit is already registered');
    }
    throw err;
  }
}

export type VerifierState = 'ready' | 'preparing' | 'failed' | 'blocked';

/** Whether markets can be made on a verifier. */
export async function verifierState(
  verifier: Verifier,
  database: Db = getDb(),
): Promise<{ state: VerifierState; reason: string | null }> {
  if (verifier.blockedReason !== null) return { state: 'blocked', reason: verifier.blockedReason };
  const copies = await imagesState(database, verifier.manifest);
  return { state: copies.state, reason: copies.state === 'failed' ? copies.error : null };
}

/**
 * Refuses a new market, or a new submission (issue #82), on a verifier that isn't ready for one: a
 * submission there would be copied and charged for a run that can never be judged.
 */
export async function requireReady(
  verifier: Verifier,
  database: Db = getDb(),
  what: 'markets' | 'submissions' = 'markets',
): Promise<void> {
  const { state, reason } = await verifierState(verifier, database);
  if (state === 'ready') return;
  if (state === 'preparing') {
    // For those from before there were copies.
    await wantImages(database, imagesOf(verifier.manifest), new Date(), true);
    throw new ApiError(503, 'verifier_not_ready', 'the verifier is being prepared; try again in a few minutes');
  }
  throw new ApiError(422, 'verifier_unusable', `this verifier takes no new ${what}: ${reason}`);
}

/** Blocks a verifier for new markets, or allows it again (null). */
export async function blockVerifier(id: string, reason: string | null, database: Db = getDb()): Promise<Verifier> {
  const [row] = await database.update(verifiers).set({ blockedReason: reason }).where(eq(verifiers.id, id)).returning();
  return row;
}

/** Marks a verifier official (checked and maintained by the platform), or not (issue #77). */
export async function setVerifierOfficial(
  id: string,
  official: boolean,
  by: string,
  database: Db = getDb(),
): Promise<Verifier> {
  const [before] = await database.select({ official: verifiers.official }).from(verifiers).where(eq(verifiers.id, id));
  const [row] = await database.update(verifiers).set({ official }).where(eq(verifiers.id, id)).returning();
  auditOfficial(row, before?.official ?? null, by);
  return row;
}

/**
 * Who made a verifier official, or not, and when (#78's review): an event, and a JSON line in the
 * logs with the verifier and its old and new value, which the events table has no column for.
 */
export function auditOfficial(v: Verifier, before: boolean | null, by: string): void {
  if (before === v.official) return;
  events.log('verifier.official', { accountId: by });
  console.info(
    JSON.stringify({
      level: 'info',
      msg: 'verifier official',
      verifier: v.slug,
      id: v.id,
      before,
      after: v.official,
      by,
    }),
  );
}

/** Verifiers an account may register per day, when not only admins may. */
const PER_DAY = 5;

/** Who may register verifiers: admins, and everybody once `VERIFIER_AUTHORS` says so. */
export async function requireAuthor(
  accountId: string,
  isAdmin: boolean,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<void> {
  if (isAdmin) return;
  if (process.env.VERIFIER_AUTHORS !== 'everyone') {
    throw new ApiError(403, 'forbidden', 'only admins register verifiers for now');
  }
  const [today] = await database
    .select({ n: count() })
    .from(verifiers)
    .where(and(eq(verifiers.createdBy, accountId), gt(verifiers.createdAt, new Date(now.getTime() - 86_400_000))));
  if (today.n >= PER_DAY) throw new ApiError(429, 'rate_limited', `at most ${PER_DAY} verifiers per day`);
}
