/**
 * #78: "view full source (N lines)" counts every line of the challenge's repository, as the fetch node reports it
 * (`lineCount` in the fetch report, `challenges.source_lines`); a node from before it sends none, and the count is
 * of the module file, as before.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges } from '@/db/schema';
import { FetchLease } from '@/lib/contract';
import { challengeStatement } from '@/server/challenge-source';
import { createChallenge } from '@/server/challenges';
import { fakeSnapshotter, setSnapshotter } from '@/server/snapshots';
import { queueSnapshotter } from '@/server/snapshots/queue';
import { handle, registerNode, type Deps } from '@/verify-worker/app';
import { closePool, db, makeTrader, makeVerifier, resetDatabase } from './helpers';
import { standIn } from '../../scripts/stand-in';

const SOURCE = 'namespace Challenges\n\ntheorem collatz : True := trivial\n\nend Challenges\n';
const ref = { repoUrl: 'https://github.com/example/challenges', commit: 'c'.repeat(40) };

beforeEach(resetDatabase);
afterAll(async () => {
  setSnapshotter(null);
  await closePool();
});

async function challengeWith(lines: number | null) {
  const files = { 'Challenges.lean': SOURCE };
  setSnapshotter(fakeSnapshotter(files, lines === null ? {} : { [ref.repoUrl]: lines }));
  const verifier = await makeVerifier();
  const creator = await makeTrader('creator');
  const { challenge } = await createChallenge(
    {
      title: 'Collatz',
      verifierId: verifier.id,
      locator: { git: ref, params: { module: 'Challenges', theorem: 'Challenges.collatz' } },
      createdBy: creator.id,
    },
    db,
  );
  return challenge;
}

describe('#78: the source line count', () => {
  it('is the repository’s, as the snapshot reported it, stored on the challenge', async () => {
    const challenge = await challengeWith(48_213);
    const [stored] = await db.select().from(challenges).where(eq(challenges.id, challenge.id));
    expect(stored.sourceLines).toBe(48_213);
    const statement = await challengeStatement(stored, { manifest: standIn }, { db });
    expect(statement?.totalLines).toBe(48_213);
    // The page says it is the repository’s (#385).
    expect(statement?.linesOf).toBe('repository');
  });

  it('is the module file’s when the snapshot gave none, as from an old fetch node', async () => {
    const challenge = await challengeWith(null);
    const [stored] = await db.select().from(challenges).where(eq(challenges.id, challenge.id));
    expect(stored.sourceLines).toBeNull();
    const statement = await challengeStatement(stored, { manifest: standIn }, { db });
    expect(statement?.totalLines).toBe(5);
    expect(statement?.linesOf).toBe('module');
  });
});

describe('#78: a fetch node’s line count', () => {
  let deps: Deps;
  let token: string;
  const post = (path: string, auth: string, body: unknown = {}) =>
    handle(
      new Request(`https://verify.test${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${auth}` },
        body: JSON.stringify(body),
      }),
      deps,
    );
  const fetched = {
    kind: 'fetched',
    sha256: 'a'.repeat(64),
    bundleSha256: 'b'.repeat(64),
    bytes: 10,
    keptFile: SOURCE,
  };
  const take = (report: unknown) =>
    queueSnapshotter({
      db: () => db,
      waitMs: 9_000,
      everyMs: 3_000,
      sleep: async () => {
        const res = await post('/v1/fetches', token);
        if (res.status !== 200) return;
        const l = FetchLease.parse(await res.json());
        await post(`/v1/fetches/${l.fetchId}/report`, l.token, { leaseNo: l.leaseNo, report });
      },
    }).take(ref, 'Challenges.lean');

  beforeEach(async () => {
    const store = { endpoint: 'https://acct.r2.example', bucket: 'b', accessKeyId: 'AK', secretAccessKey: 'SK' };
    const stored = (async () => new Response(null, { headers: { 'content-length': '10' } })) as unknown as typeof fetch;
    deps = { db, secret: 's'.repeat(40), store, now: () => new Date(), send: stored };
    token = await registerNode(
      db,
      'fetch-1',
      new Date(Date.now() + 1e7),
      { cpus: 2, memoryMb: 1000, diskMb: 1000 },
      'fetch',
    );
  });

  it('comes through to the snapshot when the node sends it', async () => {
    expect((await take({ ...fetched, lineCount: 1234 })).lineCount).toBe(1234);
  });

  it('is absent from an old node’s report, which is still taken', async () => {
    expect((await take(fetched)).lineCount).toBeNull();
  });

  it('is refused when it isn’t a count', async () => {
    await expect(take({ ...fetched, lineCount: -1 })).rejects.toMatchObject({ code: 'snapshots_busy' });
  });
});
