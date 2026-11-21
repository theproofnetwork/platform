/**
 * The data shapes of F-003: locators (specs/platform.md, "Core concepts"),
 * the job a verifier receives, and the verdict it writes
 * (specs/features/F-003-runner.md, "Verifier contract").
 *
 * Everything here arrives from untrusted users or untrusted verifier output,
 * so every shape is validated with Zod before it is used.
 */
import { z } from 'zod';

const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Full git object ids: SHA-1 (40 hex) or SHA-256 (64 hex) repositories. */
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/**
 * Lean module and theorem names. Deliberately conservative: no whitespace,
 * quotes, shell metacharacters or path separators, so a name can never
 * change the meaning of a file path or a command line.
 */
const LEAN_NAME = /^[\p{L}_][\p{L}\p{N}_'!?]*(?:\.[\p{L}_][\p{L}\p{N}_'!?]*)*$/u;

export const GitCommit = z
  .object({
    repoUrl: z
      .url()
      .max(500)
      .refine((u) => u.startsWith('https://'), 'only https repositories are accepted'),
    commit: z.string().regex(GIT_OBJECT_ID, 'a full git commit id'),
    /** sha256 over the commit's content, fixed when the locator was created. */
    sha256: z.string().regex(SHA256_HEX, 'a sha256 hex digest'),
  })
  .strict();
export type GitCommit = z.infer<typeof GitCommit>;

export const LeanName = z.string().min(1).max(200).regex(LEAN_NAME, 'a Lean name');

export const ChallengeLocator = z
  .object({ git: GitCommit, module: LeanName, theorem: LeanName })
  .strict();
export type ChallengeLocator = z.infer<typeof ChallengeLocator>;

export const SubmissionLocator = z.object({ git: GitCommit, module: LeanName }).strict();
export type SubmissionLocator = z.infer<typeof SubmissionLocator>;

/**
 * A container image pinned by content, never by tag: `name@sha256:…` (a
 * registry digest) or a bare local image id `sha256:…` (local development).
 */
export const PinnedImage = z
  .string()
  .max(300)
  .regex(/^(?:[a-z0-9][a-z0-9._\-/:]*@)?sha256:[0-9a-f]{64}$/, 'an image pinned by its sha256 digest');

export const VerifierLocator = z.object({ git: GitCommit, image: PinnedImage }).strict();
export type VerifierLocator = z.infer<typeof VerifierLocator>;

export const Job = z
  .object({
    challenge: ChallengeLocator,
    submission: SubmissionLocator,
    verifier: VerifierLocator,
  })
  .strict();
export type Job = z.infer<typeof Job>;

/** What the verifier reads from `/in/job.json`: the challenge and submission locators. */
export function jobFileContent(job: Job): string {
  // JSON.stringify escapes newlines, so the result is always a single line.
  return JSON.stringify({ challenge: job.challenge, submission: job.submission });
}

export const VERDICTS = ['passed', 'rejected', 'couldnt_finish'] as const;
export const Verdict = z.enum(VERDICTS);
export type Verdict = z.infer<typeof Verdict>;

export const ReasonCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, 'a lower_snake_case reason code');

/** `/out/verdict.json` as the verifier must write it. */
export const VerdictFile = z
  .object({
    verdict: Verdict,
    reason: ReasonCode,
    message: z.string().max(20_000),
    hashes: z.record(z.string().max(200), z.string().max(200)),
    versions: z.record(z.string().max(200), z.string().max(200)),
  })
  .strict();
export type VerdictFile = z.infer<typeof VerdictFile>;

/** Reasons the runner itself assigns (F-003). Verifiers may use their own codes too. */
export const RUNNER_REASONS = {
  timeout: 'timeout',
  outOfMemory: 'out_of_memory',
  verifierError: 'verifier_error',
  runsDisagree: 'runs_disagree',
} as const;

/** The fixed machine every run gets for now (F-003, "Running"). Tiers come later. */
export const MACHINE = {
  vcpus: 4,
  memoryGb: 16,
  diskGb: 150,
  timeLimitMs: 6 * 60 * 60 * 1000,
} as const;
export type MachineSpec = typeof MACHINE;
