import type { SourceListing } from './sources';
import { openArchive, readArchived } from './sources';

/** The `path` a source page is asked for, if one. */
export function pickedPath(search: Record<string, string | string[] | undefined>): string | null {
  const path = search.path;
  return typeof path === 'string' && path.length > 0 && path.length <= 8192 && !path.includes('\0') ? path : null;
}

/**
 * The file a source page shows (#148): the one asked for, else the first shown; with its bytes, or `missing` when
 * the copy doesn't show such a file.
 */
export async function loadPicked(
  sha256: string | null,
  listing: SourceListing,
  asked: string | null,
): Promise<{ path: string; bytes: Uint8Array } | { path: string; missing: true } | null> {
  if (!sha256 || !listing.files) return null;
  const path = asked ?? listing.files.find((f) => f.shown)?.path ?? null;
  if (path === null) return null;
  const archive = await openArchive(sha256);
  const found = archive && (await readArchived(archive, path));
  return found ? { path, bytes: found.bytes } : { path, missing: true };
}
