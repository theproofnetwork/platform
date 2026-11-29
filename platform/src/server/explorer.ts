import type { Why } from './snapshots/source-archive';
import { loadSaved, readFrom, sourceListing, theoremLines, type SourceListing, type SourceOwner } from './sources';

/**
 * What the file explorer of a saved copy shows at a path (#148), like a classic "Index of /" page: a directory's
 * entries, or one file's bytes. Built from the stored files' list only, so a path names a stored file or a directory
 * of them, or nothing (404); it never reaches anything else.
 */

export interface DirEntry {
  name: string;
  /** Its path in the repository. */
  path: string;
  dir: boolean;
  /** A file's size; a directory has none. */
  bytes: number | null;
  /** A file the copy doesn't keep, and why. */
  why: Why | null;
}

export type ExplorerNode =
  | { kind: 'dir'; path: string; entries: DirEntry[] }
  | {
      kind: 'file';
      path: string;
      bytes: number;
      /** Its content; null when the copy doesn't keep it (`why`), or it can't be read now. */
      content: Uint8Array | null;
      why: Why | null;
      /** The theorem's declaration in a challenge's module file, 1-based and inclusive. */
      marked: { start: number; end: number } | null;
    };

export interface ExplorerView {
  listing: SourceListing;
  node: ExplorerNode;
}

const byName = (a: DirEntry, b: DirEntry) =>
  a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** The explorer at `path` (`explorerPath`'s, already checked); null when nothing is there. */
export async function explore(owner: SourceOwner, path: string): Promise<ExplorerView | null> {
  // The archive's index is read once, for the list and the file.
  const found = await loadSaved(owner);
  const listing = await sourceListing(owner, undefined, found);
  const file = listing.files.find((f) => f.path === path);
  if (file) {
    const content = file.shown ? await readFrom(found, path) : null;
    const marked =
      owner.of === 'challenge' && content
        ? await theoremLines(owner.row, new TextDecoder().decode(content)).then((t) =>
            t && t.path === path ? { start: t.start, end: t.end } : null,
          )
        : null;
    return { listing, node: { kind: 'file', path, bytes: file.bytes, content, why: file.why, marked } };
  }
  const prefix = path === '' ? '' : `${path}/`;
  const entries = new Map<string, DirEntry>();
  for (const f of listing.files) {
    if (!f.path.startsWith(prefix)) continue;
    const rest = f.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    const name = slash < 0 ? rest : rest.slice(0, slash);
    if (name === '' || entries.has(name)) continue;
    entries.set(
      name,
      slash < 0
        ? { name, path: f.path, dir: false, bytes: f.bytes, why: f.why }
        : { name, path: prefix + name, dir: true, bytes: null, why: null },
    );
  }
  // The root always is, even empty: it says what is stored. Any other directory is only where files are.
  if (path !== '' && entries.size === 0) return null;
  return { listing, node: { kind: 'dir', path, entries: [...entries.values()].sort(byName) } };
}
