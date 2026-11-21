import { z } from 'zod';

/**
 * Locators (specs/platform.md, "Core concepts"), as Zod. These are the same
 * shapes as the runner's `runner/schemas/job.schema.json`, so the job this
 * platform sends the runner parses there unchanged; `server/verification/job.ts`
 * also validates every job against the runner's published job schema. Keep the two
 * in step until they share a package.
 *
 * Everything here comes from untrusted users, so the patterns are strict: no
 * name can change the meaning of a file path or a command line.
 */

const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Full git object ids: SHA-1 (40 hex) or SHA-256 (64 hex) repositories. */
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/**
 * Lean module and theorem names: ASCII only (the runner's pattern), so a
 * lookalike letter such as a Cyrillic і can't pass for another name. No
 * whitespace, quotes, shell metacharacters or path separators.
 */
const LEAN_NAME = /^[A-Za-z_][A-Za-z0-9_'!?]*(?:\.[A-Za-z_][A-Za-z0-9_'!?]*)*$/;
/**
 * The runner's machines can reach only GitHub's git ranges, so a repository
 * anywhere else could never be fetched.
 */
const GITHUB_REPO = /^https:\/\/github\.com(?::443)?\/[A-Za-z0-9._~%/-]+$/;

export const GitCommit = z
  .object({
    repoUrl: z
      .url()
      .max(500)
      .regex(GITHUB_REPO, 'a public GitHub repository, such as https://github.com/owner/repo')
      .meta({
        description: 'A public GitHub repository, over https. Other hosts are not accepted.',
        example: 'https://github.com/example/challenges',
      }),
    commit: z
      .string()
      .regex(GIT_OBJECT_ID, 'a full git commit id')
      .meta({ description: 'A full commit id (40 or 64 hex characters).' }),
    sha256: z.string().regex(SHA256_HEX, 'a sha256 hex digest').meta({
      description: 'sha256 over the commit’s content. The runner refuses to run if the content no longer matches.',
    }),
  })
  .strict()
  .meta({ id: 'GitCommit' });
export type GitCommit = z.infer<typeof GitCommit>;

export const LeanName = z.string().min(1).max(200).regex(LEAN_NAME, 'a Lean name');

export const ChallengeLocator = z
  .object({
    git: GitCommit,
    module: LeanName.meta({ example: 'Challenges.Collatz' }),
    theorem: LeanName.meta({ example: 'collatz' }),
  })
  .strict()
  .meta({ id: 'ChallengeLocator' });
export type ChallengeLocator = z.infer<typeof ChallengeLocator>;

export const SubmissionLocator = z
  .object({ git: GitCommit, module: LeanName.meta({ example: 'Solution' }) })
  .strict()
  .meta({ id: 'SubmissionLocator' });
export type SubmissionLocator = z.infer<typeof SubmissionLocator>;

/** A container image reference pinned by digest, never by tag. */
export const PinnedImage = z
  .string()
  .max(300)
  .regex(/^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/, 'an image pinned by its sha256 digest');

/** A folder in a repository, relative, without `..` (the runner's `RepoFolder`). */
export const RepoFolder = z
  .string()
  .max(200)
  .regex(
    /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/,
    'a relative folder such as verifiers/lean',
  );

export const VerifierLocator = z
  .object({
    git: GitCommit,
    folder: RepoFolder.meta({ description: 'The verifier’s folder in that repository.', example: 'verifiers/lean' }),
    image: PinnedImage,
  })
  .strict()
  .meta({ id: 'VerifierLocator' });
export type VerifierLocator = z.infer<typeof VerifierLocator>;

/** What the platform sends to the runner's `POST /v1/runs`: exactly the runner's `Job`. */
export const Job = z
  .object({ challenge: ChallengeLocator, submission: SubmissionLocator, verifier: VerifierLocator })
  .strict()
  .meta({ id: 'Job' });
export type Job = z.infer<typeof Job>;

export const VERDICTS = ['passed', 'rejected', 'couldnt_finish'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const ReasonCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'a lower_snake_case reason code');

/**
 * A browsable link to a module's source on GitHub; `null` for a URL it can't
 * make one from. Display only.
 */
export function sourceUrl(git: { repoUrl: string; commit: string }, module: string): string | null {
  const base = git.repoUrl.replace(/\.git$/, '').replace(/\/+$/, '');
  const path = `${module.split('.').join('/')}.lean`;
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(base)) return `${base}/blob/${git.commit}/${path}`;
  return null;
}
