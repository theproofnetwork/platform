/** A challenge from one Lean file (issue #137): through `POST /markets`, stored as an ordinary snapshot. */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { challenges, verifiers, type Verifier } from '@/db/schema';
import { runs } from '@/db/verify-schema';
import { MATHLIB, MAX_FILE_BYTES } from '@/lib/single-file';
import { challengeStatement } from '@/server/challenge-source';
import { createChallenge } from '@/server/challenges';
import { archiveFromBundle } from '@/server/snapshots/git';
import { snapshotKey } from '@/server/snapshots/key';
import { standInChecking } from '../../scripts/stand-in';
import { api, personWithToken } from './api-client';
import { closePool, db, makeTrader, makeVerifier, resetDatabase } from './helpers';

// Stored as on a server without Workers: in a folder (`SNAPSHOT_STORE=dir:`), read back from there.
const store = mkdtempSync(path.join(tmpdir(), 'single-file-store-'));
process.env.SNAPSHOT_STORE = `dir:${store}`;

const LEAN = 'v4.34.0-rc2';
const MATHLIB_COMMIT = MATHLIB[LEAN][0].commit;
const FILE =
  'import Mathlib\n\nnamespace Challenge\n\ntheorem target : Irrational (Real.sqrt 2) := by\n  sorry\n\nend Challenge\n';
const params = { module: 'Challenge', theorem: 'Challenge.target' };
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

let verifier: Verifier;
beforeEach(async () => {
  await resetDatabase();
  const made = await makeVerifier('lean');
  [verifier] = await db
    .update(verifiers)
    .set({ manifest: standInChecking, versions: { lean: LEAN } })
    .where(eq(verifiers.id, made.id))
    .returning();
});
afterAll(async () => {
  rmSync(store, { recursive: true, force: true });
  await closePool();
});

const open = (token: string, file: unknown, more: object = {}) =>
  api('POST', '/markets', {
    token,
    body: {
      newChallenge: { title: 'Root two is irrational', locator: { params }, file, ...more },
      verifier: 'lean',
      dueAt: inDays(30),
    },
  });

describe('a challenge from one Lean file (issue #137)', () => {
  it('F-137-AC1: becomes an ordinary snapshot, checked by the verifier as a repository’s would be', async () => {
    const alice = await personWithToken('alice');
    const detail = await api('GET', '/verifiers/lean');
    expect(detail.body.singleFile).toEqual({
      lean: LEAN,
      mathlib: [{ commit: MATHLIB_COMMIT, label: expect.any(String) }],
    });

    const res = await open(alice.token, { text: FILE, mathlib: MATHLIB_COMMIT });
    expect(res.status).toBe(202);
    const [challenge] = await db.select().from(challenges);
    expect(challenge).toMatchObject({ repoUrl: null, params, source: FILE });
    expect(challenge.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(challenge.statement).toContain('theorem target');

    // Stored where a fetched snapshot is, under its own sha256, and git reads back the tree it was recorded with.
    const bundlePath = path.join(store, snapshotKey(challenge.bundleSha256!));
    expect(createHash('sha256').update(readFileSync(bundlePath)).digest('hex')).toBe(challenge.bundleSha256);
    expect((await archiveFromBundle(bundlePath, challenge.commit!)).digest).toBe(challenge.sha256);
    expect(existsSync(path.join(store, `snapshots/${challenge.sourcesSha256}.files.tar`))).toBe(true);

    // The check reads it as it reads any challenge: the bundle at the commit, with its tree digest.
    const [check] = await db.select().from(runs);
    expect(check.entrypoint).toBe('check_challenge');
    expect(check.payload.inputs).toEqual({
      challenge: { key: snapshotKey(challenge.bundleSha256!), sha256: challenge.bundleSha256, tree: challenge.sha256 },
    });
    expect(check.payload.params).toEqual({ challenge: { commit: challenge.commit, sha256: challenge.sha256, params } });

    // The page's statement comes from it, without a link to an original; the whole package is a download.
    const statement = await challengeStatement(challenge, verifier, { db });
    expect(statement).toMatchObject({ found: true, url: null, commit: challenge.commit, filePath: 'Challenge.lean' });
    const listing = await api('GET', `/challenges/${challenge.id}/source`);
    expect(listing.status).toBe(200);
    expect(listing.body.files.map((f: { path: string }) => f.path).sort()).toEqual([
      'Challenge.lean',
      'lake-manifest.json',
      'lakefile.toml',
      'lean-toolchain',
    ]);
    expect(listing.body.archiveUrl).toMatch(/\/source\/archive$/);
  });

  it('F-137-AC1: the same file on the same Mathlib is the same challenge; another Mathlib another', async () => {
    const creator = (await makeTrader('creator')).id;
    const make = (mathlib: string | null) =>
      createChallenge(
        {
          title: 'T',
          verifierId: verifier.id,
          locator: { git: null, params },
          createdBy: creator,
          file: { text: FILE.replace('import Mathlib\n', mathlib ? 'import Mathlib\n' : ''), mathlib },
        },
        db,
      );
    const first = await make(MATHLIB_COMMIT);
    expect(first.created).toBe(true);
    const again = await make(MATHLIB_COMMIT);
    expect(again).toMatchObject({ created: false, challenge: { id: first.challenge.id } });
    const none = await make(null);
    expect(none.created).toBe(true);
    expect(none.challenge.commit).not.toBe(first.challenge.commit);
  });

  it('F-137-AC2: refuses an oversized, a non-UTF-8 and a multi-module file with a clear error, storing nothing', async () => {
    const alice = await personWithToken('alice');
    const before = stored();
    const cases: [unknown, number, string, RegExp][] = [
      [{ text: `${'-- x\n'.repeat(MAX_FILE_BYTES / 4)}`, mathlib: null }, 422, 'file_too_large', /at most 256 KB/],
      // JSON carries text: what isn't UTF-8 arrives as a lone surrogate.
      [{ text: 'theorem t : True := trivial -- \ud800\n', mathlib: null }, 422, 'file_not_utf8', /UTF-8/],
      [
        { text: 'import Mathlib\nimport Challenge.Defs\ntheorem t : True := trivial\n', mathlib: MATHLIB_COMMIT },
        422,
        'file_not_one_module',
        /imports Challenge\.Defs.*one module/,
      ],
      [
        { text: 'import Mathlib\ntheorem t : True := trivial\n', mathlib: null },
        422,
        'file_not_one_module',
        /choose a Mathlib/,
      ],
      [{ text: FILE, mathlib: 'f'.repeat(40) }, 400, 'validation_error', /offers no Mathlib/],
    ];
    for (const [file, status, code, message] of cases) {
      const res = await open(alice.token, file);
      expect(res.status, code).toBe(status);
      expect(res.body.error).toMatchObject({ code, message: expect.stringMatching(message) });
    }
    expect(
      await open(
        alice.token,
        { text: FILE, mathlib: MATHLIB_COMMIT },
        { locator: { params, git: { repoUrl: 'https://github.com/x/y', commit: '1'.repeat(40) } } },
      ),
    ).toMatchObject({
      status: 400,
      body: { error: { code: 'validation_error', message: 'give a repository or a file, not both' } },
    });
    expect(await db.select().from(challenges)).toHaveLength(0);
    expect(stored()).toEqual(before);
  });

  it('is refused for a verifier that doesn’t say its Lean version', async () => {
    await db.update(verifiers).set({ versions: {} }).where(eq(verifiers.id, verifier.id));
    const alice = await personWithToken('alice');
    expect((await api('GET', '/verifiers/lean')).body.singleFile).toBeNull();
    const res = await open(alice.token, { text: FILE, mathlib: null });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('single_file_unsupported');
  });
});

/** What the store holds. */
const stored = () =>
  existsSync(path.join(store, 'snapshots')) ? readdirSync(path.join(store, 'snapshots')).sort() : [];
