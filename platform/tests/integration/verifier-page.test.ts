import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { markets, verifiers } from '@/db/schema';
import { api } from './api-client';
import { closePool, db, makeMarket, makeTrader, makeVerifier, resetDatabase } from './helpers';

/**
 * What a verifier's page shows beside its title and under its info box (#78), as `GET /verifiers/{id}` returns
 * it: who registered it, how many markets are on it and their volume, and its other versions.
 */

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

describe('a verifier’s page data (#78)', () => {
  it('I78: says who registered it, how many markets are on it and what they traded in all', async () => {
    const author = await makeTrader('author');
    const creator = await makeTrader('creator');
    const lean = await makeVerifier('lean');
    await db.update(verifiers).set({ createdBy: author.id }).where(eq(verifiers.id, lean.id));
    const a = await makeMarket(creator.id, 'first');
    const b = await makeMarket(creator.id, 'second');
    await db.update(markets).set({ volumeMicro: 12_500_000n }).where(eq(markets.id, a.marketId));
    await db.update(markets).set({ volumeMicro: 7_000_000n }).where(eq(markets.id, b.marketId));

    const res = await api('GET', '/verifiers/lean');
    expect(res.status).toBe(200);
    expect(res.body.creator).toEqual({ handle: 'author', official: false, url: expect.stringMatching(/\/u\/author$/) });
    expect(res.body.marketCount).toBe(2);
    expect(res.body.volumeMicro).toBe('19500000');
    expect(res.body.otherVersions).toEqual([]);
  });

  it('I78: a verifier nobody registered and with no markets has no creator, 0 markets and no volume', async () => {
    await makeVerifier('lean');
    const res = await api('GET', '/verifiers/lean');
    expect(res.body).toMatchObject({ creator: null, marketCount: 0, volumeMicro: '0', otherVersions: [] });
  });

  it('I78: its other versions are the verifiers from the same folder of the same repository, newest first', async () => {
    const lean = await makeVerifier('lean');
    const version = async (slug: string, commit: string, folder: string, daysAgo: number) =>
      db.insert(verifiers).values({
        ...lean,
        id: undefined,
        slug,
        commit: commit.repeat(40),
        folder,
        createdAt: new Date(Date.now() - daysAgo * 86_400_000),
        blockedReason: slug === 'lean-old' ? 'Replaced by a newer version.' : null,
      });
    await version('lean-old', '1', lean.folder, 90);
    await version('lean-older', '2', lean.folder, 200);
    await version('other-folder', '3', 'verifiers/other', 10);

    const res = await api('GET', '/verifiers/lean');
    expect(res.body.otherVersions.map((v: { slug: string }) => v.slug)).toEqual(['lean-old', 'lean-older']);
    expect(res.body.otherVersions[0]).toMatchObject({ state: 'blocked', locator: { folder: lean.folder } });
    // Each of them lists this one.
    const old = await api('GET', '/verifiers/lean-old');
    expect(old.body.otherVersions.map((v: { slug: string }) => v.slug)).toEqual(['lean', 'lean-older']);
  });
});
