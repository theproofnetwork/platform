import { z } from 'zod';
import { AnyValues } from './contract/parameters';

/**
 * Locators (specs/platform.md, "Core concepts"), as Zod.
 *
 * Everything here comes from untrusted users, so the patterns are strict: no
 * name can change the meaning of a file path or a command line.
 */

const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Full git object ids: SHA-1 (40 hex) or SHA-256 (64 hex) repositories. */
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/**
 * Lean module and theorem names: ASCII only, so a
 * lookalike letter such as a Cyrillic і can't pass for another name. No
 * whitespace, quotes, shell metacharacters or path separators.
 */
const LEAN_NAME = /^[A-Za-z_][A-Za-z0-9_'!?]*(?:\.[A-Za-z_][A-Za-z0-9_'!?]*)*$/;
/**
 * Repositories are snapshotted from GitHub only, over https (`server/snapshots/`):
 * one host whose behaviour we know, and never `file:`, `ssh:` or a local path.
 */
const GITHUB_REPO = /^https:\/\/github\.com(?::443)?\/(?!\.{1,2}\/)[A-Za-z0-9._~-]+\/(?!\.{1,2}$)[A-Za-z0-9._~-]+$/;

const RepoUrl = z
  .url()
  .max(500)
  .regex(GITHUB_REPO, 'a public GitHub repository, such as https://github.com/owner/repo')
  .meta({
    description: 'A public GitHub repository, over https. Other hosts are not accepted.',
    example: 'https://github.com/example/challenges',
  });
const CommitId = z
  .string()
  .regex(GIT_OBJECT_ID, 'a full git commit id')
  .meta({ description: 'A full commit id (40 or 64 hex characters).' });
const Sha256 = z.string().regex(SHA256_HEX, 'a sha256 hex digest');

/**
 * A repository at a commit, as a user names it. The platform snapshots it
 * (`server/snapshots/`) and computes the hashes itself; users never send one.
 */
export const GitRef = z.object({ repoUrl: RepoUrl, commit: CommitId }).strict().meta({ id: 'GitRef' });
export type GitRef = z.infer<typeof GitRef>;

/** One spelling of a GitHub repository: its names don't tell cases apart, and `.git` is the same repository. */
export function canonical(git: GitRef): GitRef {
  const m = /^https:\/\/github\.com(?::443)?\/([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(git.repoUrl);
  if (!m) return git;
  return { ...git, repoUrl: `https://github.com/${m[1].toLowerCase()}/${m[2].toLowerCase()}` };
}

/** A verifier's repository at a commit, with the sha256 over its content. */
export const GitCommit = z
  .object({
    repoUrl: RepoUrl,
    commit: CommitId,
    sha256: Sha256.meta({ description: 'sha256 over the commit’s content.' }),
  })
  .strict()
  .meta({ id: 'GitCommit' });
export type GitCommit = z.infer<typeof GitCommit>;

/**
 * A repository the platform stored as a git bundle in its snapshot store when
 * the challenge or the submission was created, so no
 * run depends on the author's repository still existing (F-005-AC9).
 */
export const Snapshot = z
  .object({
    commit: CommitId,
    sha256: Sha256.meta({
      description: 'The commit’s tree digest (`contract/tree-digest.sh`); the verifier recomputes it.',
    }),
    bundleSha256: Sha256.meta({
      description: 'sha256 over the bundle file: its name in the snapshot store (`snapshots/<bundleSha256>.bundle`).',
    }),
  })
  .strict()
  .meta({ id: 'Snapshot' });
export type Snapshot = z.infer<typeof Snapshot>;

export const LeanName = z.string().min(1).max(200).regex(LEAN_NAME, 'a Lean name');

/** A challenge as a user names it: the verifier's fields, and a repository if it wants one. */
export const ChallengeLocator = z
  .object({
    git: GitRef.nullable().default(null),
    params: AnyValues.meta({ example: { module: 'Challenges.Collatz', theorem: 'collatz' } }),
  })
  .strict()
  .meta({ id: 'ChallengeLocator' });
export type ChallengeLocator = z.infer<typeof ChallengeLocator>;

/**
 * Files uploaded with a submission (#33), by the name its verifier declares: the sha256 of one of the
 * submitter's own finished uploads (`POST /uploads`).
 */
export const SubmissionFileRefs = z
  .record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), Sha256)
  .refine((f) => Object.keys(f).length <= 4, 'at most 4 files')
  .meta({
    description:
      'Optional files beside the repository, by the name the verifier declares (`parameters.submission.files`): the sha256 of one of your own finished uploads (`POST /uploads`). For Lean: `export`, the zstd-compressed lean4export of the proof. A submission with one passes only if its commit compiles and passes and the uploaded file passes too.',
    example: { export: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08' },
  });

/** A submission as a user names it: a repository at a commit, the verifier's fields, and uploaded files. */
export const SubmissionLocator = z
  .object({
    git: GitRef,
    params: AnyValues.meta({ example: { module: 'Solution' } }),
    files: SubmissionFileRefs.optional(),
  })
  .strict()
  .meta({ id: 'SubmissionLocator' });
export type SubmissionLocator = z.infer<typeof SubmissionLocator>;

/** A container image reference pinned by digest, never by tag. */
export const PinnedImage = z
  .string()
  .max(300)
  .regex(/^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/, 'an image pinned by its sha256 digest');

/** A folder in a repository, relative, without `..`. */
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
