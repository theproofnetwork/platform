/**
 * The job the platform sends to the runner (F-003 API). Submissions are
 * validated against the runner's own published JSON Schema before they are
 * queued (F-005-AC8), so the platform and the runner can't disagree on what
 * a valid job is.
 */
import { readFileSync } from 'node:fs';
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';

export interface GitCommit {
  repoUrl: string;
  commit: string;
  sha256: string;
}

export interface Job {
  challenge: { git: GitCommit; module: string; theorem: string };
  submission: { git: GitCommit; module: string };
  verifier: { git: GitCommit; folder: string; image: string };
}

/** The runner's published schema; the runner keeps it in sync with its types. */
export const JOB_SCHEMA_PATH = new URL('../../runner/schemas/job.schema.json', import.meta.url);

const validate = new Ajv2020({ allErrors: true, strict: true }).compile<Job>(JSON.parse(readFileSync(JOB_SCHEMA_PATH, 'utf8')) as object);

export class InvalidJobError extends Error {
  override readonly name = 'InvalidJobError';
  readonly code = 'invalid_job';
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`The job doesn't match the runner's job schema: ${issues.join('; ')}`);
    this.issues = issues;
  }
}

/** Returns the job when it matches the runner's job schema, and throws InvalidJobError otherwise. */
export function parseJob(input: unknown): Job {
  if (validate(input)) return structuredClone(input);
  throw new InvalidJobError((validate.errors ?? []).map(describe));
}

function describe(error: ErrorObject): string {
  return `${error.instancePath || '(job)'} ${error.message ?? 'is invalid'}`;
}
