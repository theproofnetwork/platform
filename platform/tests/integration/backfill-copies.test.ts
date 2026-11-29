/**
 * #148: the backfill of browsable copies (`npm run sources:backfill`): a challenge or submission with a stored
 * snapshot and no copy gets one, made from its bundle, the same bytes a snapshot taken now makes; a fetch node's
 * shallow bundle works too. A missing bundle, or one whose tree isn't the snapshot's, is counted and left alone.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges, submissions } from '@/db/schema';
import { backfillBrowsableCopies } from '@/server/snapshots/backfill';
import { takeSnapshot, type TakenSnapshot } from '@/server/snapshots/git';
import { dirStore } from '@/server/snapshots/store';
import { closePool, db, makeChallenge, makeTrader, resetDatabase } from './helpers';

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};
const git = (...args: string[]) => execFileSync('git', args, { env: gitEnv }).toString().trim();
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let work: string;
let store: ReturnType<typeof dirStore>;
let taken: TakenSnapshot;
let commit: string;
let shallowBundle: string;

beforeAll(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'pxbf-'));
  const repo = path.join(work, 'repo');
  await mkdir(repo);
  git('-C', repo, 'init', '-q', '-b', 'main');
  await writeFile(path.join(repo, 'Old.lean'), 'old\n');
  git('-C', repo, 'add', '-A');
  git('-C', repo, 'commit', '-q', '-m', 'one');
  await writeFile(path.join(repo, 'Challenges.lean'), 'theorem collatz : True := trivial\n');
  await writeFile(path.join(repo, 'logo.png'), Buffer.from([0x89, 0, 1]));
  git('-C', repo, 'add', '-A');
  git('-C', repo, 'commit', '-q', '-m', 'two');
  commit = git('-C', repo, 'rev-parse', 'HEAD');
  store = dirStore(path.join(work, 'store'));
  // As the local snapshotter takes it: the whole history.
  taken = await takeSnapshot({ repoUrl: `file://${repo}`, commit }, { allowLocal: true });
  await store.put(taken.snapshot.bundleSha256, taken.bundlePath);
  // As a fetch node takes it (`fetch.sh`): the commit alone.
  const bare = path.join(work, 'shallow.git');
  git('init', '-q', '--bare', bare);
  git('-C', bare, 'fetch', '-q', '--depth=1', `file://${repo}`, `+${commit}:refs/heads/snapshot`);
  const file = path.join(work, 'shallow.bundle');
  git('-C', bare, 'bundle', 'create', '-q', file, 'refs/heads/snapshot');
  shallowBundle = sha(readFileSync(file));
  await store.put(shallowBundle, file);
});
beforeEach(resetDatabase, 60_000);
afterAll(async () => {
  await taken?.cleanup();
  await rm(work, { recursive: true, force: true });
  await closePool();
});

async function challengeWith(slug: string, bundleSha256: string, tree = taken.snapshot.sha256) {
  const c = await makeChallenge(slug);
  const [row] = await db
    .update(challenges)
    .set({ commit, sha256: tree, bundleSha256, sourcesSha256: null })
    .where(eq(challenges.id, c.id))
    .returning();
  return row;
}

describe('#148: backfilling browsable copies from stored bundles', () => {
  it('I148: makes the same copy a snapshot makes now, from a full or a shallow bundle, and stores it', async () => {
    const full = await challengeWith('full', taken.snapshot.bundleSha256);
    const shallow = await challengeWith('shallow', shallowBundle);
    const owner = await makeTrader('alice');
    const [sub] = await db
      .insert(submissions)
      .values({
        challengeId: full.id,
        verifierId: full.verifierId,
        accountId: owner.id,
        repoUrl: 'https://github.com/alice/proof',
        commit,
        sha256: taken.snapshot.sha256,
        bundleSha256: shallowBundle,
        params: {},
        status: 'passed',
      })
      .returning();
    const missing = await challengeWith('missing', 'e'.repeat(64));
    const wrong = await challengeWith('wrong', taken.snapshot.bundleSha256, '0'.repeat(64));

    const counts = await backfillBrowsableCopies(db, store);
    expect(counts).toEqual({ made: 3, missing: 1, mismatched: 1, failed: 0 });

    const row = async (id: string) => (await db.select().from(challenges).where(eq(challenges.id, id)))[0];
    expect((await row(full.id)).sourcesSha256).toBe(taken.sources.sha256);
    expect((await row(shallow.id)).sourcesSha256).toBe(taken.sources.sha256);
    expect((await db.select().from(submissions).where(eq(submissions.id, sub.id)))[0].sourcesSha256).toBe(
      taken.sources.sha256,
    );
    expect((await row(missing.id)).sourcesSha256).toBeNull();
    expect((await row(wrong.id)).sourcesSha256).toBeNull();
    const stored = await store.readSources(taken.sources.sha256, 0, 10_000_000);
    expect(Buffer.from(stored!).equals(readFileSync(taken.sources.path))).toBe(true);
    expect(
      readFileSync(path.join(work, 'store', `snapshots/${taken.sources.sha256}.files.tar`)).equals(
        readFileSync(taken.sources.path),
      ),
    ).toBe(true);

    // Again: nothing left to make.
    expect(await backfillBrowsableCopies(db, store)).toEqual({ made: 0, missing: 1, mismatched: 1, failed: 0 });
  });
});
