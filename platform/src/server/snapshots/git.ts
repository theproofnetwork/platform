import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GitRef, Snapshot } from '@/lib/locators';
import { SnapshotError, type SnapshotErrorCode } from './errors';
import { ArchiveBuilder } from './source-archive';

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
 * entry of `git ls-tree -r -z <commit>`, in that order. A submodule (a gitlink) has no
 * content in the repository: its record is `"160000 <commit id> <path>\0"`, it counts no
 * lines and isn't in the browsable copy. It is copied as it is, so it is an empty folder
 * once checked out, as Lake leaves it in a dependency (#176); the first one's path is
 * returned, as challenges and submissions refuse them.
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
  /** A larger file is data, not source: its lines aren't counted (#78, as `executor/src/inspect.pl`). */
  maxCountedFileBytes: 1024 * 1024,
};

/** The most lines a snapshot reports (the fetch report's `lineCount`, a Postgres `integer`). */
export const MAX_LINE_COUNT = 2_147_483_647;
/** As git tells text from binary: no NUL in the first this many bytes. */
const TEXT_PROBE_BYTES = 8000;
export type Limits = typeof LIMITS;

export { SnapshotError, type SnapshotErrorCode };

export interface TakenSnapshot {
  snapshot: Snapshot;
  /** The bundle file; gone after `cleanup`. */
  bundlePath: string;
  /** `keepFile`'s content at the commit, cut at `maxKeptFileBytes`; null when it isn't a file there. */
  keptFile: string | null;
  /**
   * How many lines the commit's text files have (#78): each regular file of at most `maxCountedFileBytes` without a
   * NUL in its first 8000 bytes, a line ended by `\n` or by the end of the file. As a fetch node counts them.
   */
  lineCount: number;
  /** The browsable copy of its text files (#148, `source-archive.ts`); gone after `cleanup`. */
  sources: { path: string; sha256: string; bytes: number };
  /** The path of the commit's first submodule (#176), as text; null when it has none. */
  submodule: string | null;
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
    const { digest, kept, lines } = await treeDigest(git, repo, entries, options.keepFile, limits);
    const sourcesPath = path.join(dir, 'sources.tar');
    const archive = await sourceArchive(git, repo, entries);
    await writeFile(sourcesPath, archive);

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
      lineCount: lines,
      sources: { path: sourcesPath, sha256: createHash('sha256').update(archive).digest('hex'), bytes: archive.length },
      submodule: submodulePath(entries),
      cleanup,
    };
  } catch (err) {
    await cleanup();
    if (err instanceof SnapshotError) throw err;
    throw new SnapshotError('snapshot_failed', `the snapshot failed: ${(err as Error).message}`);
  }
}

/**
 * The browsable copy (#148) of a snapshot already stored, made from its bundle: for challenges and submissions from
 * before copies were kept (`scripts/backfill-browsable-copies.ts`). As `inspect.pl` reads a bundle: into a fresh
 * bare repository whose `shallow` file names the commit, since a fetch node's bundle has no parents. `digest` is
 * the commit's tree digest, to check against the one recorded with the snapshot.
 */
export async function archiveFromBundle(
  bundlePath: string,
  commit: string,
  options: { limits?: Partial<Limits> } = {},
): Promise<{ archive: Buffer; digest: string }> {
  const limits = { ...LIMITS, ...options.limits };
  if (!COMMIT.test(commit)) throw new Error('not a full commit id');
  const dir = await mkdtemp(path.join(tmpdir(), 'pxb-'));
  try {
    const git = gitIn(dir, true);
    const repo = path.join(dir, 'repo.git');
    await git.ok(['init', '--bare', '--quiet', repo], 'init');
    await writeFile(path.join(repo, 'shallow'), `${commit}\n`);
    await git.ok(
      ['-C', repo, 'fetch', '--quiet', '--no-write-fetch-head', bundlePath, '+refs/heads/snapshot:refs/heads/snapshot'],
      'fetch from the bundle',
    );
    const head = (await git.ok(['-C', repo, 'rev-parse', 'refs/heads/snapshot'], 'rev-parse')).toString().trim();
    if (head !== commit) throw new Error(`the bundle holds ${head}, not ${commit}`);
    const entries = await listTree(git, repo, commit, limits);
    const { digest } = await treeDigest(git, repo, entries, undefined, limits);
    return { archive: await sourceArchive(git, repo, entries), digest };
  } finally {
    await rm(dir, { recursive: true, force: true });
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
  /** A blob's id; a submodule's commit id. */
  oid: string;
  path: Buffer;
  /** A blob's size; 0 for a submodule. */
  size: number;
}

/** A submodule (a gitlink): a commit of another repository, whose content isn't in this one. */
const GITLINK = '160000';

/** The commit's first submodule (#176), as the browsable copy writes a path. */
export function submodulePath(entries: { mode: string; path: Buffer }[]): string | null {
  const first = entries.find((e) => e.mode === GITLINK);
  return first ? first.path.subarray(0, 1024).toString('utf8') : null;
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
    if (mode === GITLINK && type === 'commit') {
      entries.push({ mode, oid, path: Buffer.from(record.subarray(tab + 1)), size: 0 });
      continue;
    }
    if (type !== 'blob') throw new Error(`ls-tree: an entry of type ${type}`);
    bytes += Number(size);
    entries.push({ mode, oid, path: Buffer.from(record.subarray(tab + 1)), size: Number(size) });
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
): Promise<{ digest: string; kept: string | null; lines: number }> {
  const oids = [...new Set(entries.filter((e) => e.mode !== GITLINK).map((e) => e.oid))];
  const keepOid = keepFile
    ? entries.find((e) => e.path.toString() === keepFile && e.mode !== '120000' && e.mode !== GITLINK)?.oid
    : undefined;
  const blobSha = new Map<string, string>();
  // Each blob's lines, or null for a binary one.
  const blobLines = new Map<string, number | null>();
  let kept: Buffer | null = null;

  const batch = git.start(['-C', repo, 'cat-file', '--batch'], { stdout: 'stream' });
  const parser = new BatchParser(
    (oid, hash, content, lines) => {
      blobSha.set(oid, hash);
      blobLines.set(oid, lines);
      if (oid === keepOid) kept = content;
    },
    keepOid,
    limits.maxCountedFileBytes,
  );
  batch.child.stdout.on('data', (chunk: Buffer) => parser.push(chunk));
  batch.child.stdin.end(oids.map((o) => `${o}\n`).join(''));
  const result = await batch.done;
  if (result.code !== 0 || parser.error || blobSha.size !== oids.length) {
    throw new Error(parser.error ?? `cat-file failed: ${result.stderr.trim()}`);
  }

  const digest = createHash('sha256');
  for (const e of entries) {
    // A submodule's commit id stands for its content, which isn't here.
    digest.update(`${e.mode} ${e.mode === GITLINK ? e.oid : blobSha.get(e.oid)} `);
    digest.update(e.path);
    digest.update('\0');
  }
  // Every path counts, a blob at two paths twice; links and files over the limit don't.
  let lines = 0;
  for (const e of entries)
    if (e.mode.startsWith('100') && e.size <= limits.maxCountedFileBytes) lines += blobLines.get(e.oid) ?? 0;
  const keptText = kept === null ? null : (kept as Buffer).subarray(0, limits.maxKeptFileBytes).toString('utf8');
  return {
    digest: digest.digest('hex'),
    kept: keptText === null || keptText.includes('\0') ? null : keptText,
    lines: Math.min(lines, MAX_LINE_COUNT),
  };
}

/**
 * The browsable copy (#148): every file in `ls-tree` order, with the content of each regular file the archive may
 * take, read a second time through `git cat-file --batch`, one blob at a time.
 */
async function sourceArchive(git: Git, repo: string, all: TreeEntry[]): Promise<Buffer> {
  // A submodule is no file of the repository (#176).
  const entries = all.filter((e) => e.mode !== GITLINK);
  const builder = new ArchiveBuilder();
  const wanted = entries.filter((e) => ArchiveBuilder.wants(e.mode, e.size));
  let next = 0;
  // Adds the entries up to the next one whose content comes, and that one with it.
  const upTo = (content: Buffer | null) => {
    for (; next < entries.length; next++) {
      const e = entries[next];
      if (content !== null && ArchiveBuilder.wants(e.mode, e.size)) {
        builder.add({ mode: e.mode, path: e.path, size: e.size, content });
        next += 1;
        return;
      }
      builder.add({ mode: e.mode, path: e.path, size: e.size, content: null });
    }
  };
  if (wanted.length > 0) {
    const batch = git.start(['-C', repo, 'cat-file', '--batch'], { stdout: 'stream' });
    let seen = 0;
    const parser = new BatchParser((_oid, _hash, content) => {
      seen += 1;
      upTo(content ?? Buffer.alloc(0));
    }, true);
    batch.child.stdout.on('data', (chunk: Buffer) => parser.push(chunk));
    batch.child.stdin.end(wanted.map((e) => `${e.oid}\n`).join(''));
    const result = await batch.done;
    if (result.code !== 0 || parser.error || seen !== wanted.length) {
      throw new Error(parser.error ?? `cat-file failed: ${result.stderr.trim()}`);
    }
  }
  upTo(null);
  return builder.finish();
}

/** Parses `git cat-file --batch` output: `<oid> blob <size>\n<content>\n`, hashing as it goes. */
class BatchParser {
  error: string | null = null;
  private pending = Buffer.alloc(0);
  private body: {
    oid: string;
    remaining: number;
    seen: number;
    hash: Hash;
    keep: Buffer[] | null;
    newlines: number;
    binary: boolean;
    /** Small enough to count its lines. */
    counted: boolean;
    last: number;
  } | null = null;
  private newline = false;

  constructor(
    /** `lines`: the blob's lines, ended by `\n` or by its end; null when it is binary (a NUL in its first 8000 bytes). */
    private readonly onBlob: (oid: string, sha256: string, content: Buffer | null, lines: number | null) => void,
    /** The blob whose content to keep, or `true`: every blob's. */
    private readonly keepOid: string | true | undefined,
    /** Blobs larger than this aren't counted: their `lines` is null. */
    private readonly countUpTo = Infinity,
  ) {}

  private done(): void {
    const { oid, hash, keep, newlines, binary, counted, last, seen } = this.body!;
    const lines = binary || !counted ? null : seen === 0 ? 0 : newlines + (last === 10 ? 0 : 1);
    this.onBlob(oid, hash.digest('hex'), keep ? Buffer.concat(keep) : null, lines);
    this.body = null;
    this.newline = true;
  }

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
        const b = this.body;
        b.hash.update(part);
        b.keep?.push(Buffer.from(part));
        if (b.seen < TEXT_PROBE_BYTES && part.subarray(0, TEXT_PROBE_BYTES - b.seen).includes(0)) b.binary = true;
        if (!b.binary && b.counted) for (let i = part.indexOf(10); i >= 0; i = part.indexOf(10, i + 1)) b.newlines += 1;
        if (take > 0) b.last = part[take - 1];
        b.seen += take;
        b.remaining -= take;
        data = data.subarray(take);
        if (b.remaining === 0) this.done();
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
          seen: 0,
          hash: createHash('sha256'),
          keep: this.keepOid === true || oid === this.keepOid ? [] : null,
          newlines: 0,
          binary: false,
          counted: Number(size) <= this.countUpTo,
          last: -1,
        };
        if (this.body.remaining === 0) this.done();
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
