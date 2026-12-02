import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SnapshotError, takeSnapshot } from '@/server/snapshots/git';
import { setSnapshotter, snapshot, type Taken } from '@/server/snapshots';
import { dirStore, s3Store, snapshotKey } from '@/server/snapshots/store';
import type { S3Client } from '@aws-sdk/client-s3';

/**
 * Snapshots (F-005, "Snapshots"): the platform's copy of a repository at a commit.
 * Taken from local repositories here (`allowLocal`); production takes only github.com.
 */

const repoRoot = path.resolve(__dirname, '../../..');
let work: string;

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { env: gitEnv })
    .toString()
    .trim();

function repo(name: string, files: Record<string, string>): { dir: string; url: string; commit: string } {
  const dir = path.join(work, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'first');
  return { dir, url: `file://${dir}`, commit: git(dir, 'rev-parse', 'HEAD') };
}

/** The tree digest, written down a second time. */
function referenceDigest(dir: string, commit: string): string {
  return execFileSync(
    'bash',
    [
      '-c',
      'source "$1"; tree_digest "$2" "$3"',
      '_',
      `${repoRoot}/platform/tests/unit/fixtures/tree-digest.sh`,
      dir,
      commit,
    ],
    {
      env: gitEnv,
    },
  )
    .toString()
    .trim();
}

beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), 'snapshots-test-'));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('taking a snapshot', () => {
  it('computes the verifier’s tree digest, over odd names, modes and symlinks', async () => {
    const r = repo('odd', {
      'lakefile.toml': 'name = "x"\n',
      'Challenge.lean': 'theorem t : True := trivial\n',
      'd/sp ace.lean': 'x',
      'd/ünï.lean': 'y',
      'd/new\nline': 'z',
      empty: '',
    });
    chmodSync(path.join(r.dir, 'empty'), 0o755);
    symlinkSync('Challenge.lean', path.join(r.dir, 'link'));
    git(r.dir, 'add', '-A');
    git(r.dir, 'commit', '-q', '-m', 'second');
    const commit = git(r.dir, 'rev-parse', 'HEAD');

    const taken = await takeSnapshot({ repoUrl: r.url, commit }, { allowLocal: true, keepFile: 'Challenge.lean' });
    try {
      expect(taken.snapshot.commit).toBe(commit);
      expect(taken.snapshot.sha256).toBe(referenceDigest(r.dir, commit));
      expect(taken.keptFile).toBe('theorem t : True := trivial\n');
      const bundle = readFileSync(taken.bundlePath);
      expect(taken.snapshot.bundleSha256).toBe(execFileSync('sha256sum', [taken.bundlePath]).toString().split(' ')[0]);
      expect(bundle.subarray(0, 15).toString()).toBe('# v2 git bundle');
    } finally {
      await taken.cleanup();
    }
    expect(existsSync(taken.bundlePath)).toBe(false);
  });

  it('#78: counts the lines of the text files only, as a fetch node does', async () => {
    const theorem = 'theorem x : True := sorry\n\n-- end\n';
    const r = repo('lines', {
      'dir/A.lean': theorem, // 3
      'copy.lean': theorem, // 3 again: each path counts
      README: 'no final newline', // 1
      'crlf.txt': 'a\r\nb\r\n', // 2
      empty: '', // 0
      binary: '\x89PNG\r\n\x1a\n\0\0\nmore\n', // binary: 0
      'huge.txt': 'x\n'.repeat(600_000), // over 1 MiB: 0
      'late-nul.txt': `${'y\n'.repeat(5000)}\0`, // the NUL past the first 8000 bytes: text, 5001
    });
    symlinkSync('README', path.join(r.dir, 'link')); // a link: 0
    git(r.dir, 'add', '-A');
    git(r.dir, 'commit', '-q', '-m', 'second');
    const commit = git(r.dir, 'rev-parse', 'HEAD');
    const taken = await takeSnapshot({ repoUrl: r.url, commit }, { allowLocal: true });
    try {
      // The same files and count as executor/tests/inspect.rs.
      expect(taken.lineCount).toBe(3 + 3 + 1 + 2 + 5001);
    } finally {
      await taken.cleanup();
    }
  });

  it('writes a complete bundle: its history passes index-pack --strict, as the verifier checks it', async () => {
    const r = repo('history', { a: '1' });
    writeFileSync(path.join(r.dir, 'b'), '2');
    git(r.dir, 'add', '-A');
    git(r.dir, 'commit', '-q', '-m', 'second');
    const commit = git(r.dir, 'rev-parse', 'HEAD');
    // A later commit is not in the snapshot.
    writeFileSync(path.join(r.dir, 'c'), '3');
    git(r.dir, 'add', '-A');
    git(r.dir, 'commit', '-q', '-m', 'third');

    const taken = await takeSnapshot({ repoUrl: r.url, commit }, { allowLocal: true });
    try {
      const bundle = readFileSync(taken.bundlePath);
      const end = bundle.indexOf('\n\n');
      const header = bundle.subarray(0, end).toString();
      expect(header).not.toMatch(/^-/m); // no prerequisites
      const check = path.join(work, 'check');
      execFileSync('git', ['init', '-q', '--bare', check], { env: gitEnv });
      execFileSync('git', ['-C', check, 'index-pack', '--strict', '--stdin'], {
        env: gitEnv,
        input: bundle.subarray(end + 2),
      });
      expect(git(check, 'cat-file', '-t', commit)).toBe('commit');
      expect(git(check, 'rev-list', '--count', commit)).toBe('2');
    } finally {
      await taken.cleanup();
    }
  });

  it('refuses a commit that is not in the repository', async () => {
    const r = repo('missing', { a: '1' });
    await expect(takeSnapshot({ repoUrl: r.url, commit: 'f'.repeat(40) }, { allowLocal: true })).rejects.toMatchObject({
      code: 'commit_not_found',
    });
  });

  it('#176: copies a submodule without its content, by its commit id, and says where it is', async () => {
    const r = repo('submodule', {
      'A.lean': 'theorem a : True := trivial\n',
      '.gitmodules': '[submodule "vendor/sub"]\n',
    });
    git(r.dir, 'update-index', '--add', '--cacheinfo', `160000,${r.commit},vendor/sub`);
    git(r.dir, 'commit', '-q', '-m', 'gitlink');
    const commit = git(r.dir, 'rev-parse', 'HEAD');
    const taken = await takeSnapshot({ repoUrl: r.url, commit }, { allowLocal: true, keepFile: 'vendor/sub' });
    try {
      expect(taken.submodule).toBe('vendor/sub');
      expect(taken.snapshot.sha256).toBe(referenceDigest(r.dir, commit));
      // It is no file: nothing to keep, no lines, not in the browsable copy.
      expect(taken.keptFile).toBeNull();
      expect(taken.lineCount).toBe(2);
      const index = JSON.parse(
        execFileSync('tar', ['-xOf', taken.sources.path, 'qedmarket-index.json']).toString(),
      ) as { files: { path: string }[] };
      expect(index.files.map((f) => f.path)).toEqual(['.gitmodules', 'A.lean']);
      // The bundle holds the commit as it is: checked out, the submodule is an empty folder.
      const check = path.join(work, 'submodule-check');
      execFileSync('git', ['clone', '-q', taken.bundlePath, check], { env: gitEnv });
      expect(git(check, 'ls-tree', commit, 'vendor/sub')).toBe(`160000 commit ${r.commit}\tvendor/sub`);
    } finally {
      await taken.cleanup();
    }
  });

  it('says no submodule when there is none', async () => {
    const r = repo('no-submodule', { a: '1' });
    const taken = await takeSnapshot({ repoUrl: r.url, commit: r.commit }, { allowLocal: true });
    try {
      expect(taken.submodule).toBeNull();
    } finally {
      await taken.cleanup();
    }
  });

  it('refuses a repository over the limits', async () => {
    const r = repo('big', { a: 'x'.repeat(10_000) });
    await expect(
      takeSnapshot({ repoUrl: r.url, commit: r.commit }, { allowLocal: true, limits: { maxTreeBytes: 5_000 } }),
    ).rejects.toMatchObject({ code: 'repository_too_large' });
    await expect(
      takeSnapshot({ repoUrl: r.url, commit: r.commit }, { allowLocal: true, limits: { maxBundleBytes: 10 } }),
    ).rejects.toMatchObject({ code: 'repository_too_large' });
  });

  it('takes github.com over https only', async () => {
    const r = repo('local', { a: '1' });
    for (const repoUrl of [r.url, 'http://github.com/a/b', 'https://gitlab.com/a/b', 'git@github.com:a/b']) {
      await expect(takeSnapshot({ repoUrl, commit: r.commit })).rejects.toBeInstanceOf(SnapshotError);
    }
  });
});

describe('the snapshot store', () => {
  it('stores a bundle under its hash once, in a folder (the runner’s dir: store)', async () => {
    const root = path.join(work, 'store');
    const store = dirStore(root);
    const file = path.join(work, 'bundle');
    writeFileSync(file, 'bytes');
    const sha = 'a'.repeat(64);
    await store.put(sha, file);
    await store.put(sha, file);
    expect(readFileSync(path.join(root, snapshotKey(sha))).toString()).toBe('bytes');
  });

  it('puts to S3 without overwriting, with a checksum, and takes "already there" as done', async () => {
    const file = path.join(work, 'bundle-s3');
    writeFileSync(file, 'bytes');
    const sent: Array<Record<string, unknown>> = [];
    let status = 200;
    const client = {
      send: async (command: { input: Record<string, unknown> }) => {
        sent.push(command.input);
        if (status !== 200) throw Object.assign(new Error('nope'), { $metadata: { httpStatusCode: status } });
        return {};
      },
    } as unknown as S3Client;
    const store = s3Store(client, 'bucket');
    await store.put('b'.repeat(64), file);
    expect(sent[0]).toMatchObject({
      Bucket: 'bucket',
      Key: `snapshots/${'b'.repeat(64)}.bundle`,
      IfNoneMatch: '*',
      ChecksumAlgorithm: 'SHA256',
    });
    status = 412;
    await store.put('b'.repeat(64), file);
    status = 403;
    await expect(store.put('b'.repeat(64), file)).rejects.toThrow('nope');
  });
});

describe('a challenge’s or a submission’s snapshot (#176)', () => {
  const taken = (submodule: string | null): Taken => ({
    snapshot: { commit: 'a'.repeat(40), sha256: 'b'.repeat(64), bundleSha256: 'c'.repeat(64) },
    keptFile: null,
    lineCount: 0,
    sources: null,
    submodule,
  });
  afterAll(() => setSnapshotter(null));

  it('refuses a submodule, which a dependency may have, and names it', async () => {
    setSnapshotter({ take: async () => taken('vendor/sub') });
    const ref = { repoUrl: 'https://github.com/a/b', commit: 'a'.repeat(40) };
    await expect(snapshot(ref)).rejects.toMatchObject({
      status: 422,
      code: 'submodules_not_supported',
      message: expect.stringContaining('"vendor/sub" is a submodule'),
    });
    setSnapshotter({ take: async () => taken(null) });
    await expect(snapshot(ref)).resolves.toMatchObject({ submodule: null });
  });
});
