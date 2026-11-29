/**
 * The statement shown on a market page (`server/challenge-source.ts`): from the
 * module file the challenge's snapshot kept, cut to the declaration. Never
 * fetched from GitHub when the page is viewed (#148).
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { challenges } from '@/db/schema';
import { challengeStatement } from '@/server/challenge-source';
import { closePool, db, makeChallenge, resetDatabase } from './helpers';
import { standIn } from '../../scripts/stand-in';

const SOURCE = `namespace Challenges

/-- Collatz. -/
theorem collatz : ∀ n ≥ 1, ∃ k, f^[k] n = 1 := sorry

end Challenges
`;

/** Any fetch at all fails the test: the statement comes from our copy only. */
let fetched: string[] = [];
beforeEach(async () => {
  fetched = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    fetched.push(String(input));
    return new Response(SOURCE);
  });
  await resetDatabase();
});
afterEach(() => vi.unstubAllGlobals());
afterAll(closePool);

async function kept(source: string | null, repoUrl = 'https://github.com/example/challenges') {
  const challenge = await makeChallenge('collatz');
  const [row] = await db.update(challenges).set({ source, repoUrl }).where(eq(challenges.id, challenge.id)).returning();
  return row;
}

describe('the statement on the market page', () => {
  it('I148: comes from the file the snapshot kept, says which copy, and fetches nothing', async () => {
    const challenge = await kept(SOURCE);
    const statement = await challengeStatement(challenge, { manifest: standIn }, { db });
    expect(statement).toMatchObject({
      found: true,
      startLine: 3,
      endLine: 4,
      code: '/-- Collatz. -/\ntheorem collatz : ∀ n ≥ 1, ∃ k, f^[k] n = 1 := sorry',
      url: `https://github.com/example/challenges/blob/${'a'.repeat(40)}/Challenges.lean#L3-L4`,
      copiedAt: challenge.createdAt.toISOString(),
      bundleSha256: '4'.repeat(64),
    });
    expect(fetched).toEqual([]);
  });

  it('I148: is absent when no file was kept, and nothing is fetched from GitHub to fill it', async () => {
    const challenge = await kept(null);
    expect(await challengeStatement(challenge, { manifest: standIn }, { db })).toBeNull();
    expect(await challengeStatement(challenge, { manifest: standIn }, { db })).toBeNull();
    expect(fetched).toEqual([]);
    const [stored] = await db.select().from(challenges).where(eq(challenges.id, challenge.id));
    expect(stored.source).toBeNull();
  });

  it('I148: a kept file of a repository outside GitHub is still shown, with no GitHub link', async () => {
    const challenge = await kept(SOURCE, 'https://gitlab.com/x/y');
    const statement = await challengeStatement(challenge, { manifest: standIn }, { db });
    expect(statement).toMatchObject({ found: true, url: null });
    expect(fetched).toEqual([]);
  });
});
