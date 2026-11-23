import type { Manifest } from '@/lib/contract';
import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { challenges, verifiers, type Challenge, type Verifier } from '@/db/schema';
import { ChallengeLocator, type VerifierLocator } from '@/lib/locators';
import { slugify } from '@/lib/slug';
import { modulePath } from '@/lib/statement';
import { ApiError } from './api/errors';
import * as events from './events';
import type { Db } from './ledger';
import { snapshot } from './snapshots';

/**
 * Challenges and verifiers: immutable locators with a human name. A new
 * challenge's repository is snapshotted (`snapshots/`): copied as a git bundle,
 * never built or run. Only verifiers interpret it, on the runner (F-003).
 */

/** Insert with a slug made from `wanted`, adding a random suffix while it is taken. */
async function withFreeSlug<T>(wanted: string, explicit: boolean, insert: (slug: string) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const slug = attempt === 0 ? wanted : `${wanted}-${randomBytes(3).toString('hex')}`;
    try {
      return await insert(slug);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      if ((err as { constraint?: string }).constraint?.endsWith('_locator_key')) throw err;
      if (explicit) throw new ApiError(409, 'slug_taken', `the slug "${wanted}" is taken`);
    }
  }
  throw new ApiError(409, 'slug_taken', 'could not find a free slug');
}

export interface CreateChallengeInput {
  title: string;
  description?: string | null;
  locator: ChallengeLocator;
  createdBy: string;
  slug?: string;
}

/**
 * Store a challenge, or return the existing one with the same locator: a
 * locator names one immutable statement, so it is one challenge. `created`
 * says which.
 *
 * A new one is snapshotted first (F-005, "Snapshots"), so a repository that
 * can't be copied is refused now, with a reason, instead of making a market no
 * run can judge. The module's file is kept from the snapshot to show the
 * statement on the market page.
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
  const { git, module, theorem } = parsed.data;
  const existing = async () => {
    const [row] = await database
      .select()
      .from(challenges)
      .where(
        and(
          eq(challenges.repoUrl, git.repoUrl),
          eq(challenges.commit, git.commit),
          eq(challenges.module, module),
          eq(challenges.theorem, theorem),
        ),
      );
    return row;
  };
  const found = await existing();
  if (found) return { challenge: found, created: false };

  const taken = await snapshot(git, modulePath(module), input.createdBy);
  try {
    const challenge = await withFreeSlug(
      input.slug ?? slugify(input.title, 'challenge'),
      !!input.slug,
      async (slug) => {
        const [row] = await database
          .insert(challenges)
          .values({
            slug,
            title: input.title,
            description: input.description ?? null,
            repoUrl: git.repoUrl,
            commit: git.commit,
            sha256: taken.snapshot.sha256,
            bundleSha256: taken.snapshot.bundleSha256,
            module,
            theorem,
            source: taken.keptFile,
            createdBy: input.createdBy,
          })
          .returning();
        return row;
      },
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

export interface CreateVerifierInput {
  name: string;
  description?: string | null;
  locator: VerifierLocator;
  manifest?: Manifest;
  createdBy: string;
  slug?: string;
}

/** Register a verifier. Admins only (the route checks): the platform builds verifier images itself (F-004). */
export async function createVerifier(input: CreateVerifierInput, database: Db = getDb()): Promise<Verifier> {
  const { git, folder, image } = input.locator;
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
          manifest: input.manifest ?? null,
          createdBy: input.createdBy,
        })
        .returning();
      return row;
    });
    events.log('verifier.created', { accountId: input.createdBy });
    return verifier;
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new ApiError(409, 'locator_conflict', 'a verifier with this repository and commit is already registered');
    }
    throw err;
  }
}
