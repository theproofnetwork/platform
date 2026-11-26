/**
 * The statement shown on a market page (`server/challenge-source.ts`): fetched
 * once from GitHub at the pinned commit, stored, and cut to the declaration.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges } from '@/db/schema';
import { challengeStatement } from '@/server/challenge-source';
import { closePool, db, makeChallenge, resetDatabase } from './helpers';
import { standIn } from '../../scripts/stand-in';

const SOURCE = `namespace Challenges

/-- Collatz. -/
theorem collatz : ∀ n ≥ 1, ∃ k, f^[k] n = 1 := sorry

end Challenges
`;

function fakeFetch(answer: () => Response) {
  const urls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return answer();
  }) as typeof fetch;
  return { fetcher, urls };
}

beforeEach(resetDatabase);
afterAll(closePool);

describe('the statement on the market page', () => {
  it('fetches the module at the pinned commit once, stores it, and shows the declaration', async () => {
    const challenge = await makeChallenge('collatz');
    const { fetcher, urls } = fakeFetch(() => new Response(SOURCE));

    const first = await challengeStatement(challenge, { manifest: standIn }, { db, fetch: fetcher });
    expect(urls).toEqual([`https://raw.githubusercontent.com/example/challenges/${'a'.repeat(40)}/Challenges.lean`]);
    expect(first).toMatchObject({
      found: true,
      startLine: 3,
      endLine: 4,
      code: '/-- Collatz. -/\ntheorem collatz : ∀ n ≥ 1, ∃ k, f^[k] n = 1 := sorry',
      url: `https://github.com/example/challenges/blob/${'a'.repeat(40)}/Challenges.lean#L3-L4`,
    });

    const [stored] = await db.select().from(challenges).where(eq(challenges.id, challenge.id));
    expect(stored.source).toBe(SOURCE);
    const again = await challengeStatement(stored, { manifest: standIn }, { db, fetch: fetcher });
    expect(again).toEqual(first);
    expect(urls).toHaveLength(1);
  });

  it('shows nothing, and stores nothing, when the file cannot be fetched', async () => {
    const challenge = await makeChallenge('collatz');
    const { fetcher } = fakeFetch(() => new Response('Not Found', { status: 404 }));
    expect(await challengeStatement(challenge, { manifest: standIn }, { db, fetch: fetcher })).toBeNull();
    const [stored] = await db.select().from(challenges).where(eq(challenges.id, challenge.id));
    expect(stored.source).toBeNull();
  });

  it('survives a network failure', async () => {
    const challenge = await makeChallenge('collatz');
    const fetcher = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    expect(await challengeStatement(challenge, { manifest: standIn }, { db, fetch: fetcher })).toBeNull();
  });

  it('never fetches for a repository outside GitHub', async () => {
    const challenge = await makeChallenge('collatz');
    const { fetcher, urls } = fakeFetch(() => new Response(SOURCE));
    expect(
      await challengeStatement(
        { ...challenge, repoUrl: 'https://gitlab.com/x/y' },
        { manifest: standIn },
        { db, fetch: fetcher },
      ),
    ).toBeNull();
    expect(urls).toEqual([]);
  });
});
