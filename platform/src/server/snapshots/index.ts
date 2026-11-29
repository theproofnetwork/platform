import { createHash } from 'node:crypto';
import type { GitRef, Snapshot } from '@/lib/locators';
import { ApiError } from '../api/errors';
import { SnapshotError, takeSnapshot, type TakeOptions } from './git';
import { queueSnapshotter } from './queue';
import { storeFromSpec, type SnapshotStore } from './store';
import { buildArchive } from './source-archive';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export { SnapshotError } from './git';

/**
 * Snapshots of challenge and submission repositories (F-005, "Snapshots"): taken
 * when a challenge or a submission is created, stored as git bundles, and referred to
 * by every job, so runs never depend on the author's repository.
 *
 * Configured by `SNAPSHOT_STORE`: `queue` on Workers, where fetch nodes take them
 * (`queue.ts`); `s3://<bucket>` or `dir:<path>` to run git here (`store.ts`).
 * Without it nothing can be snapshotted, so challenges and submissions are refused
 * with `snapshots_unavailable`.
 */
/**
 * What a snapshot gives besides itself, for display: `keepFile`'s content, and how many lines the commit's text
 * files have (#78; null from a fetch node from before it).
 */
export interface Taken {
  snapshot: Snapshot;
  keptFile: string | null;
  lineCount: number | null;
  /** The browsable copy of its text files (#148), stored as `snapshots/<sha256>.files.tar`; null from an old fetch node. */
  sources: { sha256: string; bytes: number } | null;
  /**
   * The path of its first submodule (#176), as text; null when it has none. A dependency may have them (their
   * folders are empty, as Lake leaves them); `snapshot` refuses them for challenges and submissions.
   */
  submodule: string | null;
}

export interface Snapshotter {
  /** Snapshots the repository at the commit; `keepFile` is returned for display. */
  take(ref: GitRef, keepFile?: string, accountId?: string, waitMs?: number): Promise<Taken>;
}

/** At most this many snapshots at once; at most this many more wait. */
const CONCURRENT = 2;
const WAITING = 16;

export function gitSnapshotter(store: SnapshotStore, options: Omit<TakeOptions, 'keepFile'> = {}): Snapshotter {
  let running = 0;
  const queue: Array<() => void> = [];
  const slot = async () => {
    if (running < CONCURRENT) {
      running += 1;
      return;
    }
    if (queue.length >= WAITING) {
      throw new SnapshotError('snapshots_busy', 'too many snapshots are being taken; try again in a minute');
    }
    await new Promise<void>((resolve) => queue.push(resolve));
  };
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else running -= 1;
  };
  return {
    async take(ref, keepFile) {
      await slot();
      try {
        const taken = await takeSnapshot(ref, { ...options, keepFile });
        let sources: Taken['sources'] = null;
        try {
          await store.put(taken.snapshot.bundleSha256, taken.bundlePath);
          // The browsable copy is only what pages show (#148): without it the snapshot still counts.
          try {
            await store.putSources(taken.sources.sha256, taken.sources.path);
            sources = { sha256: taken.sources.sha256, bytes: taken.sources.bytes };
          } catch (err) {
            console.error('browsable copy upload failed', err);
          }
        } catch (err) {
          console.error('snapshot upload failed', err);
          throw new SnapshotError('snapshots_unavailable', 'the snapshot could not be stored; try again later');
        } finally {
          await taken.cleanup();
        }
        return {
          snapshot: taken.snapshot,
          keptFile: taken.keptFile,
          lineCount: taken.lineCount,
          sources,
          submodule: taken.submodule,
        };
      } finally {
        release();
      }
    },
  };
}

/**
 * Made-up snapshots without fetching anything: hashes derived from the URL and the
 * commit. For tests and the seed only; a runner can't run them. `lines`: each repository's line count, by URL
 * (none: as from a fetch node from before #78).
 */
/**
 * A text file's lines as a fetch node counts them (#78, `inspect.pl`): its newlines, and one more when it doesn't
 * end in one. An empty file has none.
 */
export function countedLines(text: string): number {
  if (text === '') return 0;
  let newlines = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) newlines += 1;
  return newlines + (text.endsWith('\n') ? 0 : 1);
}

/** The README `fakeSnapshotter` adds to a browsable copy. */
export const fakeReadme = (ref: GitRef) => `# ${ref.repoUrl}\n\nA made-up repository of the seed, at ${ref.commit}.\n`;

export function fakeSnapshotter(
  files: Record<string, string> = {},
  lines: Record<string, number> = {},
  /** Where to put a browsable copy of `files` (#148), so the seed's source pages show something. */
  store?: SnapshotStore,
): Snapshotter {
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const copy = async (ref: GitRef) => {
    if (!store) return null;
    const tree = { 'README.md': fakeReadme(ref), ...files };
    const archive = buildArchive(
      Object.entries(tree)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([p, text]) => {
          const content = Buffer.from(text);
          return { mode: '100644', path: Buffer.from(p), size: content.length, content };
        }),
    );
    const sha256 = createHash('sha256').update(archive).digest('hex');
    const dir = await mkdtemp(path.join(tmpdir(), 'pxf-'));
    try {
      await writeFile(path.join(dir, 'sources.tar'), archive);
      await store.putSources(sha256, path.join(dir, 'sources.tar'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    return { sha256, bytes: archive.length };
  };
  return {
    async take(ref, keepFile) {
      const key = `${ref.repoUrl}@${ref.commit}`;
      return {
        snapshot: { commit: ref.commit, sha256: hash(`tree:${key}`), bundleSha256: hash(`bundle:${key}`) },
        keptFile: keepFile ? (files[keepFile] ?? null) : null,
        lineCount: lines[ref.repoUrl] ?? null,
        sources: await copy(ref),
        submodule: null,
      };
    },
  };
}

function unavailable(): Snapshotter {
  return {
    take: async () => {
      throw new SnapshotError('snapshots_unavailable', 'snapshots are not configured on this server (SNAPSHOT_STORE)');
    },
  };
}

/**
 * Takes a snapshot of a challenge's or a submission's repository with the current snapshotter; its errors become API
 * errors for the user. A submodule is refused here, not when copying (#176): a dependency may have one, but a module
 * of the challenge or the submission that needs its files would fail to build, which would read as a wrong proof.
 */
export async function snapshot(
  ref: GitRef,
  keepFile?: string,
  accountId?: string,
  /** How long to wait for it, at most. */
  waitMs?: number,
): Promise<Taken> {
  try {
    const taken = await getSnapshotter().take(ref, keepFile, accountId, waitMs);
    if (taken.submodule !== null) {
      throw new SnapshotError(
        'submodules_not_supported',
        `${JSON.stringify(taken.submodule)} is a submodule, and its content isn't copied: add those files to the repository, or require that repository as a dependency`,
      );
    }
    return taken;
  } catch (err) {
    if (!(err instanceof SnapshotError)) throw err;
    const unavailable = err.code === 'snapshots_unavailable' || err.code === 'snapshots_busy';
    const status = unavailable ? 503 : err.code === 'too_many_snapshots' ? 429 : 422;
    throw new ApiError(status, err.code, err.message);
  }
}

let current: Snapshotter | null = null;

export function getSnapshotter(): Snapshotter {
  if (!current) {
    const spec = process.env.SNAPSHOT_STORE;
    current = !spec ? unavailable() : spec === 'queue' ? queueSnapshotter() : gitSnapshotter(storeFromSpec(spec));
  }
  return current;
}

/** Replaces the snapshotter (tests, the seed). */
export function setSnapshotter(snapshotter: Snapshotter | null): void {
  current = snapshotter;
}
