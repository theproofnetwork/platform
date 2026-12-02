/** `scripts/replace-verifier.ts`: a new release of the official verifier takes the old one's place before going live. */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges, markets, submissions, verifiers } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import { Manifest } from '@/lib/contract';
import { createMarket } from '@/server/engine';
import { replaceVerifier, unlike } from '../../scripts/replace-verifier';
import { standInWithExports } from '../../scripts/stand-in';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

beforeEach(resetDatabase, 60_000);
afterAll(closePool);

async function twoReleases() {
  const old = await makeVerifier('lean-old');
  const made = await makeVerifier('lean-new');
  const [next] = await db
    .update(verifiers)
    .set({ manifest: Manifest.parse(standInWithExports) })
    .where(eq(verifiers.id, made.id))
    .returning();
  return { old, next };
}

describe('replacing a verifier before going live', () => {
  it('moves challenges, markets, submissions and the checks of challenges, then deletes the old one', async () => {
    const { old, next } = await twoReleases();
    const challenge = await makeChallenge('collatz', old.id);
    const creator = await makeTrader('creator');
    const { marketId } = await createMarket({
      challengeId: challenge.id,
      verifierId: old.id,
      creatorId: creator.id,
      dueAt: new Date(Date.now() + 86_400_000),
    });
    const check = `challenge:${challenge.id}:${old.id}:0`;
    await db.insert(runs).values({
      accountId: creator.id,
      subject: check,
      entrypoint: 'check_challenge',
      payload: { manifest: old.manifest, params: {}, inputs: {}, resources: {} },
      createdAt: new Date(),
    });
    await db.insert(submissions).values({
      challengeId: challenge.id,
      verifierId: old.id,
      accountId: creator.id,
      repoUrl: 'https://github.com/x/y',
      commit: 'a'.repeat(40),
      sha256: 'b'.repeat(64),
      params: {},
      status: 'rejected',
    });

    const counted = await replaceVerifier(old, next, db, false);
    expect(counted).toEqual({ challenges: 1, markets: 1, pending_markets: 0, submissions: 1, challenge_checks: 1 });
    expect((await db.select().from(verifiers)).map((v) => v.slug).sort()).toEqual(['lean-new', 'lean-old']);

    await replaceVerifier(old, next, db, true);
    expect((await db.select().from(verifiers)).map((v) => [v.slug, v.official])).toEqual([['lean-new', true]]);
    expect((await db.select().from(challenges))[0].verifierId).toBe(next.id);
    expect((await db.select().from(markets).where(eq(markets.id, marketId)))[0].verifierId).toBe(next.id);
    expect((await db.select().from(submissions))[0].verifierId).toBe(next.id);
    expect((await db.select().from(runs)).map((r) => r.subject)).toEqual([`challenge:${challenge.id}:${next.id}:0`]);
  });

  it('refuses a release that judges challenges differently', async () => {
    const { old, next } = await twoReleases();
    expect(unlike(old, next)).toBeNull();
    expect(unlike(old, old)).toMatch(/same/);
    expect(unlike(old, { ...next, versions: { lean: 'v4.99.0' } })).toMatch(/versions/);
    const params = { ...next.manifest, parameters: { ...next.manifest.parameters, submission: { fields: {} } } };
    expect(unlike(old, { ...next, manifest: params })).toMatch(/parameters/);
  });
});
