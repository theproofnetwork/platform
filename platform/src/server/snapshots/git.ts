import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GitRef, Snapshot } from '@/lib/locators';

/**
 * Taking a snapshot: a repository at a commit, copied into a git bundle without
 * running anything from it (F-005, "Snapshots").
 *
 * Everything in the repository is untrusted, so:
 * - git fetches the commit, with its history, into a fresh bare repository: no
 *   checkout, so no filters, no LFS and no submodules; no hooks; no credentials or
 *   prompts (a private repository just fails); https only (`GIT_ALLOW_PROTOCOL`),
 *   GitHub only (the locator's pattern, checked again here); `fsckObjects` on, as the
 *   verifier's `index-pack --strict` will be;
 * - the fetch has a time limit, and is killed when the repository grows past a size
 *   limit; the tree has limits on files and bytes (the verifier's), the bundle the
 *   runner's 100 MB.
 *
 * The history is needed: a bundle of a shallow fetch lacks the parent commits, and the
 * verifier refuses it (`index-pack --strict`).
 *
 * The content hash is the tree digest of `verifiers/lean/scripts/tree-digest.sh`
 * (the reference): sha256 over `"<mode> <sha256 of the blob> <path>\0"` for every
 * entry of `git ls-tree -r -z <commit>`, in that order. Submodules (gitlinks) have no
 * content in the repository and are refused.
 */

export const LIMITS = {
  fetchTimeoutMs: 120_000,
  /** The bare repository while fetching (packs and temporary files). */
  maxRepositoryBytes: 300_000_000,
  /** The runner's `MAX_SNAPSHOT_BYTES`. */
  maxBundleBytes: 100_000_000,
  /** The verifier's `FETCH_MAX_TREE_FILES` and `FETCH_MAX_TREE_BYTES`. */
  maxTreeFiles: 100_000,
  maxTreeBytes: 2 * 1024 ** 3,
  /** A file kept for display (`keepFile`) is cut here. */
  maxKeptFileBytes: 512 * 1024,
};
export type Limits = typeof LIMITS;

export type SnapshotErrorCode =
  | 'repository_unreachable'
  | 'commit_not_found'
  | 'submodules_not_supported'
  | 'repository_too_large'
  | 'snapshot_failed';

/** A repository that can't be snapshotted, with a message for the user. */
export class SnapshotError extends Error {
  override readonly name = 'SnapshotError';
  constructor(
    readonly code: SnapshotErrorCode | 'snapshots_unavailable' | 'snapshots_busy',
    message: string,
  ) {
    super(message);
  }
}

export interface TakenSnapshot {
  snapshot: Snapshot;
  /** The bundle file; gone after `cleanup`. */
  bundlePath: string;
  /** `keepFile`'s content at the commit, cut at `maxKeptFileBytes`; null when it isn't a file there. */
  keptFile: string | null;
  cleanup(): Promise<void>;
}

const GITHUB_REPO = /^https:\/\/github\.com(?::443)?\/[A-Za-z0-9._~%/-]+$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface TakeOptions {
  /** A path in the tree whose content to return (e.g. the challenge's module, for display). */
  keepFile?: string;
  /** Tests only: also accept `file://` URLs. */
  allowLocal?: boolean;
  limits?: Partial<Limits>;
}

export async function takeSnapshot(ref: GitRef, options: TakeOptions = {}): Promise<TakenSnapshot> {
  const limits = { ...LIMITS, ...options.limits };
  const local = options.allowLocal === true && ref.repoUrl.startsWith('file:///');
  if (!local && !GITHUB_REPO.test(ref.repoUrl)) {
    throw new SnapshotError('repository_unreachable', 'only https://github.com repositories can be snapshotted');
  }
  if (!COMMIT.test(ref.commit)) throw new SnapshotError('commit_not_found', 'not a full commit id');

  const dir = await mkdtemp(path.join(tmpdir(), 'pxs-'));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    const git = gitIn(dir, local);
    const repo = path.join(dir, 'repo.git');
    await git.ok(['init', '--bare', '--quiet', repo], 'init');

    await fetchCommit(git, repo, ref, limits);
    const entries = await listTree(git, repo, ref.commit, limits);
    const { digest, kept } = await treeDigest(git, repo, entries, options.keepFile, limits);

    const bundlePath = path.join(dir, 'snapshot.bundle');
    await git.ok(['-C', repo, 'bundle', 'create', '--quiet', bundlePath, 'refs/heads/snapshot'], 'bundle');
    const { size } = await stat(bundlePath);
    if (size > limits.maxBundleBytes) {
      throw new SnapshotError(
        'repository_too_large',
        `the repository's history is ${Math.ceil(size / 1e6)} MB as a bundle; at most ${limits.maxBundleBytes / 1e6} MB`,
      );
    }
    return {
      snapshot: { commit: ref.commit, sha256: digest, bundleSha256: await fileSha256(bundlePath) },
      bundlePath,
      keptFile: kept,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    if (err instanceof SnapshotError) throw err;
    throw new SnapshotError('snapshot_failed', `the snapshot failed: ${(err as Error).message}`);
  }
}

async function fetchCommit(git: Git, repo: string, ref: GitRef, limits: Limits): Promise<void> {
  const fetch = git.start([
    '-C',
    repo,
    'fetch',
    '--quiet',
    '--no-tags',
    '--no-recurse-submodules',
    '--no-write-fetch-head',
    ref.repoUrl,
    `+${ref.commit}:refs/heads/snapshot`,
  ]);
  let tooLarge = false;
  const watcher = setInterval(() => {
    void dirSize(repo).then((bytes) => {
      if (bytes > limits.maxRepositoryBytes) {
        tooLarge = true;
        fetch.kill();
      }
    });
  }, 250);
  const timer = setTimeout(() => fetch.kill(), limits.fetchTimeoutMs);
  const result = await fetch.done;
  clearInterval(watcher);
  clearTimeout(timer);

  if (tooLarge) {
    throw new SnapshotError(
      'repository_too_large',
      `the repository is larger than ${limits.maxRepositoryBytes / 1e6} MB; snapshots take a smaller one`,
    );
  }
  if (result.killed) {
    throw new SnapshotError('repository_unreachable', `fetching took longer than ${limits.fetchTimeoutMs / 1000} s`);
  }
  if (result.code !== 0) {
    const stderr = result.stderr;
    if (/not our ref|couldn't find remote ref|unadvertised object|non-commit object|bad object/i.test(stderr)) {
      throw new SnapshotError('commit_not_found', `commit ${ref.commit} is not in the repository`);
    }
    if (/fsck|bad (tree|blob|commit)|zeroPaddedFilemode|malformed/i.test(stderr)) {
      throw new SnapshotError('snapshot_failed', 'the repository has malformed objects (git fsck)');
    }
    throw new SnapshotError(
      'repository_unreachable',
      'the repository could not be fetched; it must be public on github.com',
    );
  }
  const type = (await git.run(['-C', repo, 'cat-file', '-t', ref.commit])).stdout.toString().trim();
  if (type !== 'commit') throw new SnapshotError('commit_not_found', `${ref.commit} is not a commit`);
}

interface TreeEntry {
  mode: string;
  oid: string;
  path: Buffer;
}

async function listTree(git: Git, repo: string, commit: string, limits: Limits): Promise<TreeEntry[]> {
  const out = await git.ok(['-C', repo, 'ls-tree', '-r', '-z', '-l', '--full-tree', commit], 'ls-tree');
  const entries: TreeEntry[] = [];
  let bytes = 0;
  for (let start = 0; start < out.length;) {
    const end = out.indexOf(0, start);
    const record = out.subarray(start, end < 0 ? out.length : end);
    start = end < 0 ? out.length : end + 1;
    const tab = record.indexOf(9);
    // "<mode> SP <type> SP <oid> SP+ <size>"
    const [mode, type, oid, size] = record.subarray(0, tab).toString('latin1').split(/ +/);
    if (type !== 'blob') {
      throw new SnapshotError(
        'submodules_not_supported',
        `${record.subarray(tab + 1).toString()} is a submodule; its content isn't in the repository`,
      );
    }
    bytes += Number(size);
    entries.push({ mode, oid, path: Buffer.from(record.subarray(tab + 1)) });
  }
  if (entries.length > limits.maxTreeFiles || bytes > limits.maxTreeBytes) {
    throw new SnapshotError(
      'repository_too_large',
      `the commit has ${entries.length} files and ${Math.ceil(bytes / 1e6)} MB; at most ${limits.maxTreeFiles} files and ${limits.maxTreeBytes / 1e6} MB`,
    );
  }
  return entries;
}

/** The tree digest, reading every blob once through `git cat-file --batch`. */
async function treeDigest(
  git: Git,
  repo: string,
  entries: TreeEntry[],
  keepFile: string | undefined,
  limits: Limits,
): Promise<{ digest: string; kept: string | null }> {
  const oids = [...new Set(entries.map((e) => e.oid))];
  const keepOid = keepFile
    ? entries.find((e) => e.path.toString() === keepFile && e.mode !== '120000')?.oid
    : undefined;
  const blobSha = new Map<string, string>();
  let kept: Buffer | null = null;

  const batch = git.start(['-C', repo, 'cat-file', '--batch'], { stdout: 'stream' });
  const parser = new BatchParser((oid, hash, content) => {
    blobSha.set(oid, hash);
    if (oid === keepOid) kept = content;
  }, keepOid);
  batch.child.stdout.on('data', (chunk: Buffer) => parser.push(chunk));
  batch.child.stdin.end(oids.map((o) => `${o}\n`).join(''));
  const result = await batch.done;
  if (result.code !== 0 || parser.error || blobSha.size !== oids.length) {
    throw new Error(parser.error ?? `cat-file failed: ${result.stderr.trim()}`);
  }

  const digest = createHash('sha256');
  for (const e of entries) {
    digest.update(`${e.mode} ${blobSha.get(e.oid)} `);
    digest.update(e.path);
    digest.update('\0');
  }
  const keptText = kept === null ? null : (kept as Buffer).subarray(0, limits.maxKeptFileBytes).toString('utf8');
  return { digest: digest.digest('hex'), kept: keptText === null || keptText.includes('\0') ? null : keptText };
}

/** Parses `git cat-file --batch` output: `<oid> blob <size>\n<content>\n`, hashing as it goes. */
class BatchParser {
  error: string | null = null;
  private pending = Buffer.alloc(0);
  private body: { oid: string; remaining: number; hash: Hash; keep: Buffer[] | null } | null = null;
  private newline = false;

  constructor(
    private readonly onBlob: (oid: string, sha256: string, content: Buffer | null) => void,
    private readonly keepOid: string | undefined,
  ) {}

  push(chunk: Buffer): void {
    let data = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    this.pending = Buffer.alloc(0);
    while (data.length && !this.error) {
      if (this.newline) {
        if (data[0] !== 10) this.error = 'cat-file: malformed output';
        data = data.subarray(1);
        this.newline = false;
      } else if (this.body) {
        const take = Math.min(this.body.remaining, data.length);
        const part = data.subarray(0, take);
        this.body.hash.update(part);
        this.body.keep?.push(Buffer.from(part));
        this.body.remaining -= take;
        data = data.subarray(take);
        if (this.body.remaining === 0) {
          const { oid, hash, keep } = this.body;
          this.onBlob(oid, hash.digest('hex'), keep ? Buffer.concat(keep) : null);
          this.body = null;
          this.newline = true;
        }
      } else {
        const end = data.indexOf(10);
        if (end < 0) {
          this.pending = Buffer.from(data);
          return;
        }
        const [oid, type, size] = data.subarray(0, end).toString('latin1').split(' ');
        data = data.subarray(end + 1);
        if (type !== 'blob') {
          this.error = `cat-file: ${oid} is ${type ?? 'missing'}`;
          return;
        }
        this.body = {
          oid,
          remaining: Number(size),
          hash: createHash('sha256'),
          keep: oid === this.keepOid ? [] : null,
        };
        if (this.body.remaining === 0) {
          this.onBlob(oid, this.body.hash.digest('hex'), this.body.keep ? Buffer.alloc(0) : null);
          this.body = null;
          this.newline = true;
        }
      }
    }
  }
}

// -- running git --------------------------------------------------------------

interface Result {
  code: number | null;
  killed: boolean;
  stdout: Buffer;
  stderr: string;
}
interface Started {
  child: ChildProcessWithoutNullStreams;
  done: Promise<Result>;
  kill(): void;
}
interface Git {
  start(args: string[], options?: { stdout?: 'buffer' | 'stream' }): Started;
  run(args: string[]): Promise<Result>;
  ok(args: string[], what: string): Promise<Buffer>;
}

/** Output kept from one git command (ls-tree of 100k files fits). */
const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * git with no configuration but ours: no system or user config, a fresh HOME, no
 * credentials or prompts, https only, no hooks, objects checked on the way in.
 */
function gitIn(home: string, allowFile: boolean): Git {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GIT_ALLOW_PROTOCOL: allowFile ? 'https:file' : 'https',
    GIT_PROTOCOL_FROM_USER: '0',
  };
  const config = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'credential.helper=',
    '-c',
    'transfer.fsckObjects=true',
    '-c',
    'fetch.fsckObjects=true',
    '-c',
    'protocol.version=2',
    '-c',
    'http.followRedirects=initial',
  ];
  const start = (args: string[], options: { stdout?: 'buffer' | 'stream' } = {}): Started => {
    const child = spawn('git', [...config, ...args], { env });
    let killed = false;
    const out: Buffer[] = [];
    let outBytes = 0;
    let err = '';
    if (options.stdout !== 'stream') {
      child.stdout.on('data', (c: Buffer) => {
        outBytes += c.length;
        if (outBytes > MAX_OUTPUT) {
          killed = true;
          child.kill('SIGKILL');
        } else out.push(c);
      });
    }
    child.stderr.on('data', (c: Buffer) => {
      if (err.length < 16_384) err += c.toString();
    });
    const done = new Promise<Result>((resolve) => {
      child.on('error', (e) => resolve({ code: null, killed, stdout: Buffer.alloc(0), stderr: e.message }));
      child.on('close', (code) => resolve({ code, killed, stdout: Buffer.concat(out), stderr: err }));
    });
    return {
      child,
      done,
      kill: () => {
        killed = true;
        child.kill('SIGKILL');
      },
    };
  };
  return {
    start,
    run: (args) => {
      const s = start(args);
      s.child.stdin.end();
      return s.done;
    },
    ok: async (args, what) => {
      const s = start(args);
      s.child.stdin.end();
      const r = await s.done;
      if (r.code !== 0) throw new Error(`git ${what} failed: ${r.stderr.trim().slice(0, 500)}`);
      return r.stdout;
    },
  };
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const walk = async (d: string) => {
    const items = await readdir(d, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      const p = path.join(d, item.name);
      if (item.isDirectory()) await walk(p);
      else total += (await stat(p).catch(() => ({ size: 0 }))).size;
    }
  };
  await walk(dir);
  return total;
}

function fileSha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (c) => hash.update(c))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}
