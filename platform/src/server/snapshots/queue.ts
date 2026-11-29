import { getDb } from '@/db';
import { askForFetch } from '../compute/fetches';
import { wakeMachines } from '../compute/wake';
import type { Db } from '../ledger';
import { SnapshotError } from './errors';
import type { Snapshotter } from './index';

/**
 * Snapshots taken by fetch nodes (`SNAPSHOT_STORE=queue`, on Workers). Waits
 * a while for one; asking again later picks up the same fetch, so a slow
 * start of a node costs a retry and no second copy.
 */
const MESSAGES = {
  repository_unreachable: 'the repository could not be reached; it must be public',
  commit_not_found: 'the repository has no such commit',
  // From a node from before #176, which refuses a dependency with one too.
  submodules_not_supported: 'the repository has submodules, which are not supported',
  repository_too_large: 'the repository is too large',
  snapshot_failed: 'the snapshot failed; try again later',
};

export function queueSnapshotter(
  options: { waitMs?: number; everyMs?: number; db?: () => Db; sleep?: (ms: number) => Promise<void> } = {},
): Snapshotter {
  const { waitMs: standard = 90_000, everyMs = 3_000, db = getDb } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return {
    async take(ref, keepFile, accountId, waitMs = standard) {
      for (let waited = 0; ; waited += everyMs) {
        const asked = await askForFetch(db(), ref, keepFile ?? '', accountId ?? null);
        if (asked.state === 'too_many') {
          throw new SnapshotError(
            'too_many_snapshots',
            'you have too many repositories being copied; wait for one to finish, or until tomorrow',
          );
        }
        if (asked.state === 'ended') {
          if ('error' in asked.result) throw new SnapshotError(asked.result.error, MESSAGES[asked.result.error]);
          const { sha256, bundleSha256, keptFile, lineCount, sources, submodule } = asked.result;
          return {
            snapshot: { commit: ref.commit, sha256, bundleSha256 },
            keptFile,
            lineCount: lineCount ?? null,
            sources: sources ?? null,
            submodule: submodule ?? null,
          };
        }
        if (waited === 0) wakeMachines();
        if (waited >= waitMs) {
          throw new SnapshotError('snapshots_busy', 'the repository is still being copied; try again in a minute');
        }
        await sleep(everyMs);
      }
    },
  };
}
