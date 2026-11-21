import { z } from 'zod';

/**
 * The runner's API responses (F-003), as Zod: `runner/schemas/run.schema.json`
 * and `limits.schema.json`, no stricter: an answer the runner may give must
 * never be unreadable here, or its run would never end. The platform talks to the runner only through its
 * HTTP API; `tests/unit/runner-contract.test.ts` checks these against the
 * runner's published schemas.
 */

export const RUN_STATUSES = ['waiting', 'running', 'finished', 'infrastructure_error'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

const StringMap = z.record(z.string(), z.string());

/** What a finished run reports (F-003, "Result"). */
export const RunResult = z
  .object({
    verdict: z.enum(['passed', 'rejected', 'couldnt_finish']),
    reason: z.string(),
    message: z.string(),
    hashes: StringMap,
    versions: StringMap,
    logs: StringMap,
    machineId: z.string(),
    durationMs: z.number().int().nonnegative(),
    costCents: z.number().int().nonnegative(),
    rerun: z.string().meta({ description: 'The shell script that repeats the check on any machine with Docker.' }),
  })
  .meta({ id: 'RunResult' });
export type RunResult = z.infer<typeof RunResult>;

/** What a failed run reports: why, and what it cost as far as a machine ran. */
export const InfrastructureError = z.object({
  message: z.string(),
  costCents: z.number().int().nonnegative(),
});

/** `GET /v1/runs/{id}` and the answer to `POST /v1/runs`. */
export const RunView = z.object({
  id: z.string().min(1),
  status: z.enum(RUN_STATUSES),
  result: RunResult.nullish(),
  error: InfrastructureError.nullish(),
});
export type RunView = z.infer<typeof RunView>;

/** `GET /v1/limits`. */
export const RunnerLimits = z.object({
  vcpus: z.number().int().nonnegative(),
  memoryGb: z.number().int().nonnegative(),
  diskGb: z.number().int().nonnegative(),
  timeLimitMs: z.number().int().nonnegative(),
  maxCostCents: z.number().int().nonnegative(),
  maxConcurrentRuns: z.number().int().nonnegative(),
});
export type RunnerLimits = z.infer<typeof RunnerLimits>;

/**
 * The runner's error codes (`runner/schemas/error.schema.json`). Every one of
 * them is a refusal the platform can't fix by retrying: either a bug on our
 * side (`invalid_job`, `method_not_allowed`, `payload_too_large`, …) or a
 * wrong key. `internal` comes with a 5xx and is retried.
 */
export const RUNNER_ERROR_CODES = [
  'unauthorized',
  'invalid_job',
  'missing_idempotency_key',
  'idempotency_key_mismatch',
  'not_found',
  'method_not_allowed',
  'payload_too_large',
  'internal',
] as const;
export type RunnerErrorCode = (typeof RUNNER_ERROR_CODES)[number];

/** Every error answer: `{"error": {"code", "message"}}`. */
export const RunnerErrorBody = z.object({
  error: z.object({ code: z.enum(RUNNER_ERROR_CODES), message: z.string() }),
});

/** Budget reserved for one run, in a UTC month (F-005, "Budget"). */
export interface Reservation {
  month: string;
  cents: number;
}

/** The run currently at the runner. Stored before the request is sent, so a restart sends it again. */
export interface CurrentRun {
  /** 1-based: counts every run sent for the submission (first, second, retries). */
  attempt: number;
  /** One per submission and attempt (F-005, "Recovery"): `<submission id>:<attempt>`. */
  idempotencyKey: string;
  /** Set once the runner accepted the run. */
  runId?: string;
  reservation: Reservation;
}
