import type { ErrorObject } from 'ajv';
import type { Challenge, Submission, Verifier } from '@/db/schema';
import type { Job } from '@/lib/locators';
import validate from './job.validate.js';

/**
 * The job the platform sends the runner, checked against the runner's own
 * published JSON Schema before a submission is queued (F-005-AC8), so the two
 * can't disagree on what a valid job is.
 *
 * `job.schema.json` is a copy of `runner/schemas/job.schema.json` (the image
 * is built from `platform/` alone), `job.validate.js` the code generated from it; `tests/unit/runner-contract.test.ts`
 * fails when they drift.
 */

export class InvalidJobError extends Error {
  override readonly name = 'InvalidJobError';
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`the job doesn't match the runner's job schema: ${issues.join('; ')}`);
    this.issues = issues;
  }
}

/** The job when it matches the runner's job schema; InvalidJobError otherwise. */
export function parseJob(input: unknown): Job {
  if (validate(input)) return structuredClone(input);
  throw new InvalidJobError((validate.errors ?? []).map(describe));
}

function describe(error: ErrorObject): string {
  return `${error.instancePath || '(job)'} ${error.message ?? 'is invalid'}`;
}

/**
 * The runner's job for a submission on a market's challenge and verifier: both
 * by their snapshots. Not yet validated; a challenge or submission from before
 * snapshots has no `bundleSha256`, so its job fails validation.
 */
export function jobOf(
  s: Pick<Submission, 'commit' | 'sha256' | 'bundleSha256' | 'params'>,
  c: Challenge,
  v: Verifier,
): Job {
  return {
    challenge: {
      snapshot: { commit: c.commit ?? '', sha256: c.sha256 ?? '', bundleSha256: c.bundleSha256 ?? '' },
      module: String(c.params.module ?? ''),
      theorem: String(c.params.theorem ?? ''),
    },
    submission: {
      snapshot: { commit: s.commit, sha256: s.sha256, bundleSha256: s.bundleSha256 ?? '' },
      module: String(s.params.module ?? ''),
    },
    verifier: { git: { repoUrl: v.repoUrl, commit: v.commit, sha256: v.sha256 }, folder: v.folder, image: v.image },
  };
}
