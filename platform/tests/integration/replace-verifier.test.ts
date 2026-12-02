/** `scripts/replace-verifier.ts`: a new release of the official verifier takes the old one's place before going live. */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges, markets, submissions, verifiers, type Verifier } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import { Manifest } from '@/lib/contract';
import { createMarket } from '@/server/engine';
import { counts, replaceVerifier, unlike } from '../../scripts/replace-verifier';
import { standInChecking, standInWithExports } from '../../scripts/stand-in';
import { closePool, db, makeChallenge, makeTrader, makeVerifier, resetDatabase } from './helpers';

beforeEach(resetDatabase, 60_000);
afterAll(closePool);

/** The old release, official, and a newer one that only adds `verify_export`. */
async function twoReleases() {
  const old = await makeVerifier('lean-old');
  await db
    .update(verifiers)
    .set({ official: true, createdAt: new Date(Date.now() - 86_400_000) })
    .where(eq(verifiers.id, old.id));
  const made = await makeVerifier('lean-new');
  const [next] = await db
    .update(verifiers)
    .set({ manifest: Manifest.parse(standInWithExports) })
    .where(eq(verifiers.id, made.id))
    .returning();
  const [from] = await db.select().from(verifiers).where(eq(verifiers.id, old.id));
  return { old: from, next };
}

async function withMarket(old: Verifier) {
  const challenge = await makeChallenge('collatz', old.id);
  const creator = await makeTrader('creator');
  const { marketId } = await createMarket({
    challengeId: challenge.id,
    verifierId: old.id,
    creatorId: creator.id,
    dueAt: new Date(Date.now() + 86_400_000),
  });
  const run = async (subject: string, status: 'running' | 'done') =>
    db.insert(runs).values({
      accountId: creator.id,
      subject,
      entrypoint: 'check_challenge',
      payload: { manifest: old.manifest, params: {}, inputs: {}, resources: {} },
      status,
      createdAt: new Date(),
    });
  return { challenge, creator, marketId, run };
}

describe('replacing a verifier before going live', () => {
  it('moves challenges, markets, submissions and the checks of challenges, then deletes the old one', async () => {
    const { old, next } = await twoReleases();
    const { challenge, creator, marketId, run } = await withMarket(old);
    await run(`challenge:${challenge.id}:${old.id}:0`, 'done');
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
    const want = { challenges: 1, markets: 1, pending_markets: 0, submissions: 1, challenge_checks: 1 };
    expect(await counts(old, db)).toEqual(want);

    expect(await replaceVerifier(old, next, creator.id, db)).toEqual(want);
    expect((await db.select().from(verifiers)).map((v) => [v.slug, v.official])).toEqual([['lean-new', true]]);
    expect((await db.select().from(challenges))[0].verifierId).toBe(next.id);
    expect((await db.select().from(markets).where(eq(markets.id, marketId)))[0].verifierId).toBe(next.id);
    expect((await db.select().from(submissions))[0].verifierId).toBe(next.id);
    expect((await db.select().from(runs)).map((r) => r.subject)).toEqual([`challenge:${challenge.id}:${next.id}:0`]);
  });

  it('makes the new one official only if the old one was', async () => {
    const { old, next } = await twoReleases();
    const creator = await makeTrader('creator');
    await replaceVerifier({ ...old, official: false }, next, creator.id, db);
    expect((await db.select().from(verifiers)).map((v) => [v.slug, v.official])).toEqual([['lean-new', false]]);
  });

  it('refuses while a run of the old one is going, and changes nothing', async () => {
    const { old, next } = await twoReleases();
    const { challenge, creator, run } = await withMarket(old);
    await run(`challenge:${challenge.id}:${old.id}:0`, 'running');
    await expect(replaceVerifier(old, next, creator.id, db)).rejects.toThrow(/still going/);
    expect((await db.select().from(challenges))[0].verifierId).toBe(old.id);
    expect(await db.select().from(verifiers)).toHaveLength(2);
  });

  it('refuses when the new one has one of the old one’s challenges already, naming it', async () => {
    const { old, next } = await twoReleases();
    const { challenge, creator } = await withMarket(old);
    await db.insert(challenges).values({
      slug: 'collatz-again',
      title: 'collatz',
      repoUrl: challenge.repoUrl,
      commit: challenge.commit,
      sha256: challenge.sha256,
      bundleSha256: challenge.bundleSha256,
      verifierId: next.id,
      params: challenge.params,
    });
    await expect(replaceVerifier(old, next, creator.id, db)).rejects.toThrow(/collatz/);
  });

  it('refuses a release that judges challenges differently, or an older one', async () => {
    const { old, next } = await twoReleases();
    expect(unlike(old, next)).toBeNull();
    expect(unlike(old, old)).toMatch(/same/);
    expect(unlike(next, old)).toMatch(/swapped/);
    expect(unlike(old, { ...next, versions: { lean: 'v4.99.0' } })).toMatch(/versions/);
    const params = { ...next.manifest, parameters: { ...next.manifest.parameters, submission: { fields: {} } } };
    expect(unlike(old, { ...next, manifest: params })).toMatch(/parameters/);
    // A check of challenges the old one never had: no challenge would have been checked by it.
    expect(unlike(old, { ...next, manifest: Manifest.parse(standInChecking) })).toMatch(/check challenges/);
  });
});
