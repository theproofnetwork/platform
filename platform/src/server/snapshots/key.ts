/** A bundle's name in the snapshot store. */
export function snapshotKey(bundleSha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(bundleSha256)) throw new Error('not a sha256');
  return `snapshots/${bundleSha256}.bundle`;
}
