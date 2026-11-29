import { eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { challenges, markets, problems, submissions, type Challenge, type Submission } from '@/db/schema';
import { canSeeSubmissionSource, sourceArchiveApiPath, sourceFileApiPath } from '@/lib/source-view';
import { pageUrl } from './site';
import type { Db } from './ledger';
import { storeFromSpec } from './snapshots/store';
import { indexSpan, MAX_READ, parseIndex, type ArchiveIndex, type IndexEntry } from './snapshots/source-archive';
import { UUID } from '@/lib/paths';

/**
 * Reading the browsable copy of a challenge's or a submission's repository (#148), never GitHub: its index, one
 * file, or the whole archive. The archive is untrusted (its names and contents are the repository's), so its index
 * is checked against its schema, a file is read only within its own range, and pages show it as plain text.
 */

/** Bytes `start` to `end` (exclusive) of `snapshots/<sha256>.files.tar`; null when it isn't there. */
export type SourcesReader = (sha256: string, start: number, end: number) => Promise<Uint8Array | null>;

let reader: SourcesReader | null | undefined;

/**
 * Where the copies are read from: on Workers, through the verification Worker (`worker.ts`), which alone may read
 * the bucket; elsewhere the store of `SNAPSHOT_STORE`. Tests set their own.
 */
export function setSourcesReader(r: SourcesReader | null): void {
  reader = r;
}

function getReader(): SourcesReader | null {
  if (reader !== undefined) return reader;
  const spec = process.env.SNAPSHOT_STORE;
  if (!spec || spec === 'queue') return null;
  const store = storeFromSpec(spec);
  reader = (sha, start, end) => store.readSources(sha, start, end);
  return reader;
}

export interface OpenArchive {
  sha256: string;
  index: ArchiveIndex;
  dataStart: number;
}

/** The archive's index; null when it can't be read or isn't one. */
export async function openArchive(sha256: string): Promise<OpenArchive | null> {
  const read = getReader();
  if (!read || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  const first = await read(sha256, 0, 512);
  const span = first && indexSpan(first);
  if (!span) return null;
  const bytes = await read(sha256, span.start, span.end);
  if (!bytes || bytes.length !== span.end - span.start) return null;
  const index = parseIndex(bytes);
  return index ? { sha256, index, dataStart: span.dataStart } : null;
}

/** An archived file's entry by its path, with its bytes; null when it isn't one of the archived files. */
export async function readArchived(
  archive: OpenArchive,
  path: string,
): Promise<{ entry: IndexEntry & { at: number }; bytes: Uint8Array } | null> {
  const entry = archive.index.files.find((f) => f.path === path && 'at' in f);
  const read = getReader();
  if (!entry || !('at' in entry) || !read) return null;
  const start = archive.dataStart + entry.at;
  const bytes = await read(archive.sha256, start, start + entry.bytes);
  if (!bytes || bytes.length !== entry.bytes) return null;
  return { entry, bytes };
}

/** The whole archive, read a part at a time. */
export function archiveStream(sha256: string): ReadableStream<Uint8Array> | null {
  const read = getReader();
  if (!read) return null;
  let at = 0;
  return new ReadableStream({
    async pull(controller) {
      const part = await read(sha256, at, at + MAX_READ);
      if (!part || part.length === 0) return controller.close();
      controller.enqueue(part);
      at += part.length;
      if (part.length < MAX_READ) controller.close();
    },
  });
}

/** Whose repository a source page shows. */
export type SourceOwner = { of: 'challenge'; row: Challenge } | { of: 'submission'; row: Submission };

/** Who is looking: what decides whether an undecided submission's source is shown. */
export interface SourceViewer {
  accountId: string;
  admin: boolean;
}

export async function findChallengeRow(id: string, database: Db = getDb()): Promise<Challenge | null> {
  if (!UUID.test(id)) return null;
  const [row] = await database.select().from(challenges).where(eq(challenges.id, id));
  return row ?? null;
}

/**
 * A submission, if the viewer may see its source: once it passed, to everyone; before, to its submitter and admins
 * only (the private-submissions rule). `hidden`: it exists, but not for this viewer.
 */
export async function findSubmissionRow(
  id: string,
  viewer: SourceViewer | null,
  database: Db = getDb(),
): Promise<Submission | 'hidden' | null> {
  if (!UUID.test(id)) return null;
  const [row] = await database.select().from(submissions).where(eq(submissions.id, id));
  if (!row) return null;
  return canSeeSubmissionSource(row, viewer) ? row : 'hidden';
}

/** What `GET …/source` answers and the source page shows. */
export async function sourceListing(owner: SourceOwner) {
  const { of, row } = owner;
  const archive = row.sourcesSha256 ? await openArchive(row.sourcesSha256) : null;
  const snapshot =
    row.bundleSha256 && row.commit && row.sha256
      ? { commit: row.commit, sha256: row.sha256, bundleSha256: row.bundleSha256 }
      : null;
  return {
    of,
    id: row.id,
    locator: row.repoUrl && row.commit ? { repoUrl: row.repoUrl, commit: row.commit } : null,
    snapshot,
    takenAt: row.createdAt,
    sourcesSha256: row.sourcesSha256,
    files: archive
      ? archive.index.files.map((f) => ({
          path: f.path,
          mode: f.mode,
          bytes: f.bytes,
          shown: 'at' in f,
          why: 'why' in f ? f.why : null,
          url: 'at' in f ? pageUrl(sourceFileApiPath(of, row.id, f.path)) : null,
        }))
      : null,
    unlisted: archive?.index.unlisted ?? 0,
    archiveUrl: archive ? pageUrl(sourceArchiveApiPath(of, row.id)) : null,
  };
}

export type SourceListing = Awaited<ReturnType<typeof sourceListing>>;

/** The problem a challenge's markets are on, for a link back to it. */
export async function problemOfChallenge(
  challengeId: string,
  database: Db = getDb(),
): Promise<{ number: number; slug: string; title: string } | null> {
  const [row] = await database
    .select({ number: problems.number, slug: problems.slug, title: problems.title })
    .from(markets)
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(eq(markets.challengeId, challengeId))
    .limit(1);
  return row ?? null;
}
