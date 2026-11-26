import { desc, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { markets, problems, type Challenge, type Problem } from '@/db/schema';
import { looksLikeNumber } from '@/lib/problem-numbers';
import { slugify } from '@/lib/slug';
import { withFreeSlug } from './challenges';
import * as events from './events';
import type { Db } from './ledger';

/**
 * Problems: the groups markets are listed, discussed and followed under
 * (`db/schema.ts`). A problem decides nothing, so making one needs no check
 * beyond its text: the markets on it carry what resolves them.
 */

export interface CreateProblemInput {
  title: string;
  description?: string | null;
  createdBy: string;
  /** Refused when taken. */
  slug?: string;
}

export async function createProblem(
  input: CreateProblemInput & { slugHint?: string },
  database: Db = getDb(),
): Promise<Problem> {
  const asked = input.slug ?? input.slugHint ?? slugify(input.title, 'problem');
  // Never one that looks like a number, which `/p/<ref>` would read as one (issue #38).
  const wanted = looksLikeNumber(asked) ? `${asked}-problem` : asked;
  const problem = await withFreeSlug(wanted, !!input.slug, async (slug) => {
    const [row] = await database
      .insert(problems)
      .values({ slug, title: input.title, description: input.description ?? null, createdBy: input.createdBy })
      .returning();
    return row;
  });
  events.log('problem.created', { accountId: input.createdBy });
  return problem;
}

/**
 * The problem a new market on `challenge` goes under when its creator names
 * none: the one its newest market on the challenge is under, else a new one
 * with the challenge's title, description and (if free) slug.
 */
export async function problemForChallenge(
  challenge: Challenge,
  createdBy: string,
  database: Db = getDb(),
): Promise<Problem> {
  const [existing] = await database
    .select({ problem: problems })
    .from(markets)
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(eq(markets.challengeId, challenge.id))
    .orderBy(desc(markets.createdAt))
    .limit(1);
  if (existing) return existing.problem;
  return createProblem(
    { title: challenge.title, description: challenge.description, createdBy, slugHint: challenge.slug },
    database,
  );
}

/**
 * Replaces a problem's tags with `tags`, already normalized (`lib/tags.ts`
 * `normalizeTags`). Only its creator or an admin may: the caller checks.
 */
export async function setProblemTags(problemId: string, tags: string[], database: Db = getDb()): Promise<Problem> {
  const [row] = await database.update(problems).set({ tags }).where(eq(problems.id, problemId)).returning();
  return row;
}
