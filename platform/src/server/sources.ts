import { asc, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { challenges, markets, problems, submissions, verifiers, type Challenge, type Submission } from '@/db/schema';
import { parametersOf, valueOf } from '@/lib/contract/parameters';
import { excerptDeclaration, modulePath } from '@/lib/statement';
import { canSeeSubmissionSource, sourceArchiveApiPath, sourceFileApiPath } from '@/lib/source-view';
import { pageUrl } from './site';
import type { Db } from './ledger';
import { storeFromSpec } from './snapshots/store';
import {
  indexSpan,
  MAX_READ,
  parseIndex,
  type ArchiveIndex,
  type IndexEntry,
  type Why,
} from './snapshots/source-archive';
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
  // Nothing to read: a range of no bytes is refused by the Worker and ignored by S3 (which then sends everything).
  if (entry.bytes === 0) return { entry, bytes: new Uint8Array(0) };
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

/**
 * What is stored of a repository (#148): `archive`, the browsable copy of every text file; `module`, only the
 * module file a challenge's snapshot kept (`challenges.source`, from before the copies, or from an older fetch
 * node), cut at 512 KiB; `none`; or `unreadable`, a copy that can't be read right now.
 */
export type Stored = 'archive' | 'module' | 'none' | 'unreadable';

/** The kept module file is cut here (`LIMITS.maxKeptFileBytes` in `snapshots/git.ts`, `inspect.pl`). */
export const MAX_KEPT_BYTES = 512 * 1024;

export interface Saved {
  stored: Stored;
  files: { path: string; mode: string; bytes: number; shown: boolean; why: Why | null }[];
  unlisted: number;
  archive: OpenArchive | null;
  /** The module file a challenge's snapshot kept: its path in the repository and its text. */
  module: { path: string; text: string } | null;
}

/** What is stored of a repository, its archive's index opened once: pass it on to read a file from it. */
export async function loadSaved(owner: SourceOwner, database: Db = getDb()): Promise<Saved> {
  const { row } = owner;
  if (row.sourcesSha256) {
    const archive = await openArchive(row.sourcesSha256);
    if (!archive) return { stored: 'unreadable', files: [], unlisted: 0, archive: null, module: null };
    const files = archive.index.files.map((f) => ({
      path: f.path,
      mode: f.mode,
      bytes: f.bytes,
      shown: 'at' in f,
      why: 'why' in f ? f.why : null,
    }));
    return { stored: 'archive', files, unlisted: archive.index.unlisted, archive, module: null };
  }
  if (owner.of === 'challenge' && owner.row.source !== null) {
    const [verifier] = await database.select().from(verifiers).where(eq(verifiers.id, owner.row.verifierId));
    const moduleName = verifier && valueOf(parametersOf(verifier).challenge.fields, 'lean_module', owner.row.params);
    if (moduleName) {
      const text = owner.row.source;
      const path = modulePath(moduleName);
      const bytes = new TextEncoder().encode(text).length;
      const files = [{ path, mode: '100644', bytes, shown: true, why: null }];
      return { stored: 'module', files, unlisted: 0, archive: null, module: { path, text } };
    }
  }
  return { stored: 'none', files: [], unlisted: 0, archive: null, module: null };
}

/** What `GET …/source` answers and the file explorer shows. */
export async function sourceListing(owner: SourceOwner, database: Db = getDb(), loaded?: Saved) {
  const { of, row } = owner;
  const found = loaded ?? (await loadSaved(owner, database));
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
    stored: found.stored,
    sourcesSha256: row.sourcesSha256,
    files: found.files.map((f) => ({ ...f, url: f.shown ? pageUrl(sourceFileApiPath(of, row.id, f.path)) : null })),
    unlisted: found.unlisted,
    archiveUrl: found.archive ? pageUrl(sourceArchiveApiPath(of, row.id)) : null,
    /** The module file a challenge's snapshot kept was cut at 512 KiB: its end isn't stored. */
    moduleCut: found.module !== null && new TextEncoder().encode(found.module.text).length >= MAX_KEPT_BYTES - 3,
  };
}

/** A stored file's bytes, from the archive or the kept module file; null when it isn't one shown. */
export async function readSaved(owner: SourceOwner, path: string, database: Db = getDb()): Promise<Uint8Array | null> {
  return readFrom(await loadSaved(owner, database), path);
}

/** A stored file's bytes from what `loadSaved` found; null when it isn't one shown. */
export async function readFrom(found: Saved, path: string): Promise<Uint8Array | null> {
  if (found.archive) return (await readArchived(found.archive, path))?.bytes ?? null;
  if (found.module && found.module.path === path) return new TextEncoder().encode(found.module.text);
  return null;
}

/** The challenges a problem's markets are on, the soonest due first: what its file explorer can show. */
export async function problemChallenges(problemId: string, database: Db = getDb()): Promise<Challenge[]> {
  const rows = await database
    .select({ challenge: challenges })
    .from(markets)
    .innerJoin(challenges, eq(challenges.id, markets.challengeId))
    .where(eq(markets.problemId, problemId))
    .orderBy(asc(markets.dueAt));
  const seen = new Set<string>();
  return rows.map((r) => r.challenge).filter((c) => !seen.has(c.id) && !!seen.add(c.id));
}

/** The theorem's declaration in a challenge's module file, 1-based and inclusive, to mark in the explorer. */
export async function theoremLines(
  challenge: Challenge,
  text: string,
  database: Db = getDb(),
): Promise<{ path: string; start: number; end: number } | null> {
  const [verifier] = await database.select().from(verifiers).where(eq(verifiers.id, challenge.verifierId));
  if (!verifier) return null;
  const { fields } = parametersOf(verifier).challenge;
  const moduleName = valueOf(fields, 'lean_module', challenge.params);
  const theorem = valueOf(fields, 'lean_name', challenge.params);
  if (!moduleName || !theorem) return null;
  const found = excerptDeclaration(text, theorem, Number.POSITIVE_INFINITY);
  return found.found ? { path: modulePath(moduleName), start: found.startLine, end: found.endLine } : null;
}

export type SourceListing = Awaited<ReturnType<typeof sourceListing>>;

/** The problem a challenge's markets are on, for its explorer. */
export async function problemOfChallenge(
  challengeId: string,
  database: Db = getDb(),
): Promise<{ id: string; number: number; slug: string; title: string } | null> {
  const [row] = await database
    .select({ id: problems.id, number: problems.number, slug: problems.slug, title: problems.title })
    .from(markets)
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .where(eq(markets.challengeId, challengeId))
    .limit(1);
  return row ?? null;
}
