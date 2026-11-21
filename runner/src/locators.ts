/**
 * The tamper check (F-003, "Before running"): the content behind every locator
 * must still match the hash stored when the locator was created.
 */
import type { GitCommit, Job } from './contract.ts';

/**
 * Computes the sha256 of a commit's content. The production implementation
 * fetches untrusted repositories, so it must run sandboxed (like leanvfy's
 * jailed git), never directly on the service host.
 */
export interface ContentHasher {
  sha256(git: GitCommit): Promise<string>;
}

/** The content behind a locator can't be fetched (deleted repository, unreachable host). */
export class SourceUnavailableError extends Error {
  override readonly name = 'SourceUnavailableError';
}

export type LocatorName = 'challenge' | 'submission' | 'verifier';

/** Returns the first locator whose content no longer matches its hash, or null. */
export async function findTampered(job: Job, hasher: ContentHasher): Promise<LocatorName | null> {
  const locators: Array<[LocatorName, GitCommit]> = [
    ['challenge', job.challenge.git],
    ['submission', job.submission.git],
    ['verifier', job.verifier.git],
  ];
  for (const [name, git] of locators) {
    if ((await hasher.sha256(git)) !== git.sha256) return name;
  }
  return null;
}

/** For tests: hashes come from a table, keyed by repository URL and commit. */
export class TableHasher implements ContentHasher {
  readonly table = new Map<string, string>();

  set(git: Pick<GitCommit, 'repoUrl' | 'commit'>, sha256: string): void {
    this.table.set(`${git.repoUrl}@${git.commit}`, sha256);
  }

  async sha256(git: GitCommit): Promise<string> {
    const hash = this.table.get(`${git.repoUrl}@${git.commit}`);
    if (hash === undefined) throw new SourceUnavailableError(`${git.repoUrl} at ${git.commit} is unavailable`);
    return hash;
  }
}

/** For tests and trusted local runs: trusts every stored hash. */
export class TrustingHasher implements ContentHasher {
  async sha256(git: GitCommit): Promise<string> {
    return git.sha256;
  }
}
