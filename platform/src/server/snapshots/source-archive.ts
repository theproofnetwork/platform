import { z } from 'zod';

/**
 * The browsable copy of a repository at a commit (#148): a tar of its text files, made when the snapshot is taken,
 * stored next to the bundle as `snapshots/<sha256>.files.tar`. Pages read it to show a challenge's or a submission's files
 * when the original on GitHub is gone; nothing is ever run or rendered from it.
 *
 * Which files: as the line count of #78, every regular file of at most 1 MiB without a NUL in its first 8000
 * bytes, while the archive's files stay within 20 MB. The rest are listed with why they aren't there: a link, a
 * name that isn't UTF-8 or is over 1024 bytes, too large, binary, or over the cap.
 *
 * The format, byte for byte as `executor/src/inspect.pl` writes it (a test checks that both agree):
 * - a POSIX tar (ustar with pax `path` records), every number fixed (mode 644 or 755, owner 0, time 0);
 * - its first member is `qedmarket-index.json`, the list of every file in `git ls-tree` order, with each archived
 *   file's offset (`at`) counted from the end of that member, so one file is read with one range request;
 * - then one member per archived file, a pax header with its path before it; then two zero blocks.
 * Unpacked, it is the repository's text files and the index; a file of the same name as the index comes later and
 * wins. Git never allows `..`, `.` or `.git` in a path, so no member leaves the directory it is unpacked into.
 */

export const ARCHIVE = {
  /** A larger file is data, not source (#78). */
  maxFileBytes: 1024 * 1024,
  /** As git tells text from binary. */
  probeBytes: 8000,
  /** The members of the archived files, headers and padding included. */
  maxFilesBytes: 20_000_000,
  /** The index; files past it aren't listed (`unlisted`). */
  maxIndexBytes: 2_000_000,
  maxPathBytes: 1024,
};

export const INDEX_NAME = 'qedmarket-index.json';
const BLOCK = 512;

/** The most read from an archive at once: a file is at most 1 MiB, the index 2 MB. */
export const MAX_READ = 2_100_000;

export type Why = 'link' | 'name' | 'large' | 'binary' | 'capped';

/** One entry of the index: an archived file has `at`, any other `why`. */
export const IndexEntry = z.union([
  z.strictObject({
    path: z.string().max(ARCHIVE.maxPathBytes * 6),
    mode: z.enum(['100644', '100755']),
    bytes: z.number().int().min(0).max(ARCHIVE.maxFileBytes),
    at: z.number().int().min(0).max(ARCHIVE.maxFilesBytes),
  }),
  z.strictObject({
    path: z.string().max(ARCHIVE.maxPathBytes * 6),
    mode: z.enum(['100644', '100755', '120000']),
    bytes: z.number().int().min(0),
    why: z.enum(['link', 'name', 'large', 'binary', 'capped']),
  }),
]);
export type IndexEntry = z.infer<typeof IndexEntry>;

export const ArchiveIndex = z.strictObject({
  version: z.literal(1),
  files: z.array(IndexEntry).max(ARCHIVE.maxIndexBytes / 20),
  unlisted: z.number().int().min(0),
});
export type ArchiveIndex = z.infer<typeof ArchiveIndex>;

/** A file of the tree, as `git ls-tree` lists it, with its content when it may be archived. */
export interface TreeFile {
  mode: string;
  path: Buffer;
  size: number;
  /** The whole blob, for a regular file of at most `maxFileBytes`; otherwise null. */
  content: Buffer | null;
}

// A leading BOM is part of the name, as Perl keeps it: the index must say the same.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The path as the index shows it, and whether it is a name the archive takes. */
function displayPath(path: Buffer): { shown: string; ok: boolean } {
  let text: string | null = null;
  try {
    text = UTF8.decode(path);
  } catch {
    text = null;
  }
  if (text !== null && path.length <= ARCHIVE.maxPathBytes) return { shown: text, ok: true };
  // Every byte past ASCII as "?", cut to the limit: the same in Perl.
  const ascii = Buffer.from(path.subarray(0, ARCHIVE.maxPathBytes).map((b) => (b >= 0x80 ? 0x3f : b))).toString(
    'latin1',
  );
  return { shown: ascii, ok: false };
}

const padded = (n: number) => Math.ceil(n / BLOCK) * BLOCK;

function octal(n: number, digits: number): string {
  return n.toString(8).padStart(digits, '0');
}

/** A ustar header block. */
function header(name: Buffer, mode: string, size: number, type: '0' | 'x'): Buffer {
  const h = Buffer.alloc(BLOCK);
  name.subarray(0, 100).copy(h, 0);
  h.write(`${mode}\0`, 100, 'latin1');
  h.write('0000000\0', 108, 'latin1');
  h.write('0000000\0', 116, 'latin1');
  h.write(`${octal(size, 11)}\0`, 124, 'latin1');
  h.write('00000000000\0', 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  h.write('0000000\0', 329, 'latin1');
  h.write('0000000\0', 337, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${octal(sum, 6)}\0 `, 148, 'latin1');
  return h;
}

function pad(data: Buffer): Buffer {
  const rest = padded(data.length) - data.length;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(rest)]);
}

/** A pax record `<len> path=<path>\n`, its length counting its own digits. */
function paxPath(path: Buffer): Buffer {
  const base = path.length + 7;
  let len = base + String(base).length;
  if (String(len).length !== String(base).length) len = base + String(len).length;
  return Buffer.concat([Buffer.from(`${len} path=`, 'latin1'), path, Buffer.from('\n', 'latin1')]);
}

const PAX_NAME = Buffer.from('././@PaxHeader', 'latin1');

/** Makes the archive a file at a time, in `git ls-tree` order. */
export class ArchiveBuilder {
  private readonly entries: string[] = [];
  private readonly members: Buffer[] = [];
  private indexBytes = 0;
  private filesBytes = 0;
  private unlisted = 0;

  /** Whether `add` needs the file's content: a regular file the archive may take. */
  static wants(mode: string, size: number): boolean {
    return mode.startsWith('100') && size <= ARCHIVE.maxFileBytes;
  }

  add(file: TreeFile): void {
    if (this.unlisted > 0) {
      this.unlisted += 1;
      return;
    }
    const { shown, ok } = displayPath(file.path);
    let why: Why | null = null;
    let member: Buffer | null = null;
    if (file.mode === '120000') why = 'link';
    else if (!ok) why = 'name';
    else if (file.size > ARCHIVE.maxFileBytes || file.content === null) why = 'large';
    else if (file.content.subarray(0, ARCHIVE.probeBytes).includes(0)) why = 'binary';
    else {
      const pax = paxPath(file.path);
      const mode = file.mode === '100755' ? '0000755' : '0000644';
      member = Buffer.concat([
        header(PAX_NAME, '0000644', pax.length, 'x'),
        pad(pax),
        header(file.path, mode, file.content.length, '0'),
        pad(file.content),
      ]);
      if (this.filesBytes + member.length > ARCHIVE.maxFilesBytes) {
        why = 'capped';
        member = null;
      }
    }
    const entry = JSON.stringify(
      member
        ? { path: shown, mode: file.mode, bytes: file.size, at: this.filesBytes + member.length - padded(file.size) }
        : { path: shown, mode: file.mode, bytes: file.size, why },
    );
    const bytes = Buffer.byteLength(entry) + 1;
    if (this.indexBytes + bytes > ARCHIVE.maxIndexBytes) {
      this.unlisted = 1;
      return;
    }
    this.entries.push(entry);
    this.indexBytes += bytes;
    if (member) {
      this.members.push(member);
      this.filesBytes += member.length;
    }
  }

  finish(): Buffer {
    const index = Buffer.from(`{"version":1,"files":[${this.entries.join(',')}],"unlisted":${this.unlisted}}`, 'utf8');
    return Buffer.concat([
      header(Buffer.from(INDEX_NAME, 'latin1'), '0000644', index.length, '0'),
      pad(index),
      ...this.members,
      Buffer.alloc(2 * BLOCK),
    ]);
  }
}

/** The archive of a tree's files, in `git ls-tree` order. */
export function buildArchive(files: TreeFile[]): Buffer {
  const builder = new ArchiveBuilder();
  for (const file of files) builder.add(file);
  return builder.finish();
}

// -- reading ------------------------------------------------------------------------------------------------------

/** Where the index is, from the archive's first block; null when it isn't one of these archives. */
export function indexSpan(first: Uint8Array): { start: number; end: number; dataStart: number } | null {
  if (first.length < BLOCK) return null;
  const text = (from: number, to: number) => new TextDecoder('latin1').decode(first.subarray(from, to));
  const name = text(0, 100).replace(/\0+$/, '');
  if (name !== INDEX_NAME || text(156, 157) !== '0' || text(257, 263) !== 'ustar\0') return null;
  const size = text(124, 136);
  if (!/^[0-7]{11}\0$/.test(size)) return null;
  const bytes = parseInt(size.slice(0, 11), 8);
  // The index's own limit, and room for the envelope around the entries.
  if (bytes > ARCHIVE.maxIndexBytes + 100) return null;
  return { start: BLOCK, end: BLOCK + bytes, dataStart: BLOCK + padded(bytes) };
}

/** The index from its bytes; null when they aren't one. */
export function parseIndex(bytes: Uint8Array): ArchiveIndex | null {
  try {
    const parsed = ArchiveIndex.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
