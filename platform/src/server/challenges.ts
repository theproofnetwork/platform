import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { isUniqueViolation } from '@/db/errors';
import { challenges, verifiers, type Challenge, type Verifier } from '@/db/schema';
import type { ChallengeLocator, VerifierLocator } from '@/lib/locators';
import { slugify } from '@/lib/slug';
import { ApiError } from './api/errors';
import * as events from './events';
import type { Db } from './ledger';

/**
 * Challenges and verifiers: immutable locators with a human name. Nothing here
 * fetches or interprets a repository; the verification service does that,
 * sandboxed (F-003).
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
 */
export async function createChallenge(
  input: CreateChallengeInput,
  database: Db = getDb(),
): Promise<{ challenge: Challenge; created: boolean }> {
  const { git, module, theorem } = input.locator;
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
  if (found) return sameHashOr409(found, git.sha256, 'challenge');

  try {
    const challenge = await withFreeSlug(input.slug ?? slugify(input.title, 'challenge'), !!input.slug, async (slug) => {
      const [row] = await database
        .insert(challenges)
        .values({
          slug,
          title: input.title,
          description: input.description ?? null,
          repoUrl: git.repoUrl,
          commit: git.commit,
          sha256: git.sha256,
          module,
          theorem,
          createdBy: input.createdBy,
        })
        .returning();
      return row;
    });
    events.log('challenge.created', { accountId: input.createdBy });
    return { challenge, created: true };
  } catch (err) {
    // A concurrent create of the same locator won.
    const raced = isUniqueViolation(err) ? await existing() : undefined;
    if (raced) return sameHashOr409(raced, git.sha256, 'challenge');
    throw err;
  }
}

/** The same commit claimed with a different content hash is a conflict, never a silent match. */
function sameHashOr409<T extends { sha256: string }>(row: T, sha256: string, what: string) {
  if (row.sha256 !== sha256) {
    throw new ApiError(409, 'locator_conflict', `this ${what} locator is already registered with a different sha256`);
  }
  return { challenge: row, created: false } as unknown as { challenge: Challenge; created: boolean };
}

export interface CreateVerifierInput {
  name: string;
  description?: string | null;
  locator: VerifierLocator;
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
