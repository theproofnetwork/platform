/** A bundle's name in the snapshot store. */
export function snapshotKey(bundleSha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(bundleSha256)) throw new Error('not a sha256');
  return `snapshots/${bundleSha256}.bundle`;
}

/** The browsable copy of a snapshot's text files (#148, `source-archive.ts`), named by its own sha256. */
export function sourcesKey(sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('not a sha256');
  return `snapshots/${sha256}.files.tar`;
}
