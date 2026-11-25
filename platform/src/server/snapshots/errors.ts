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
    readonly code: SnapshotErrorCode | 'snapshots_unavailable' | 'snapshots_busy' | 'too_many_snapshots',
    message: string,
  ) {
    super(message);
  }
}
