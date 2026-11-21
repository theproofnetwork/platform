/**
 * The platform's side of the runner API (F-003, "API"): start a run, look at
 * a run, ask for the limits. The verification service (F-005) only talks to
 * the runner through this interface.
 */
import { z } from 'zod';
import type { Job } from './job.ts';

export const RUN_STATUSES = ['waiting', 'running', 'finished', 'infrastructure_error'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

const StringMap = z.record(z.string(), z.string());

/** What a finished run reports (F-003, "Result"). */
export const RunResult = z.object({
  verdict: z.enum(['passed', 'rejected', 'couldnt_finish']),
  reason: z.string().min(1).max(64),
  message: z.string().max(20_000),
  hashes: StringMap,
  versions: StringMap,
  logs: StringMap,
  machineId: z.string().min(1).max(200),
  durationMs: z.number().int().nonnegative(),
  costCents: z.number().int().nonnegative(),
  rerun: z.string().max(20_000),
});
export type RunResult = z.infer<typeof RunResult>;

/** What a failed run reports: why, and what it cost as far as a machine ran. */
export const InfrastructureError = z.object({
  message: z.string().max(20_000),
  costCents: z.number().int().nonnegative(),
});
export type InfrastructureError = z.infer<typeof InfrastructureError>;

/** `GET /v1/runs/{id}` and the answer to `POST /v1/runs` (runner/schemas/run.schema.json). */
export const RunView = z.object({
  id: z.string().min(1).max(200),
  status: z.enum(RUN_STATUSES),
  /** Present once the status is `finished`. */
  result: RunResult.nullish(),
  /** Present once the status is `infrastructure_error`. */
  error: InfrastructureError.nullish(),
});
export type RunView = z.infer<typeof RunView>;

/** `GET /v1/limits` (runner/schemas/limits.schema.json). */
export const RunnerLimits = z.object({
  vcpus: z.number().int().positive(),
  memoryGb: z.number().positive(),
  diskGb: z.number().positive(),
  timeLimitMs: z.number().int().positive(),
  maxCostCents: z.number().int().nonnegative(),
  maxConcurrentRuns: z.number().int().positive(),
});
export type RunnerLimits = z.infer<typeof RunnerLimits>;

export interface RunnerClient {
  /** Starts a run, or returns the run already started with this idempotency key. */
  startRun(job: Job, idempotencyKey: string): Promise<RunView>;
  getRun(id: string): Promise<RunView>;
  limits(): Promise<RunnerLimits>;
}

/** The runner couldn't be reached or failed on its side (5xx). Never a verdict; the service tries later. */
export class RunnerUnavailableError extends Error {
  override readonly name = 'RunnerUnavailableError';
}

/**
 * The runner refused a request (4xx: wrong key, a job it doesn't accept).
 * Trying again won't help, so operators have to look; never a verdict.
 */
export class RunnerRefusedError extends Error {
  override readonly name = 'RunnerRefusedError';
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface HttpRunnerClientOptions {
  /** e.g. `https://runner.internal`; paths are appended (`/v1/runs`). */
  baseUrl: string;
  /** The platform's key; every request carries it (F-003, "Only the platform may call it"). */
  platformKey: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class HttpRunnerClient implements RunnerClient {
  private readonly baseUrl: string;
  private readonly platformKey: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(options: HttpRunnerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.platformKey = options.platformKey;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetch = options.fetch ?? fetch;
  }

  async startRun(job: Job, idempotencyKey: string): Promise<RunView> {
    return this.request('/v1/runs', RunView, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      body: JSON.stringify(job),
    });
  }

  async getRun(id: string): Promise<RunView> {
    return this.request(`/v1/runs/${encodeURIComponent(id)}`, RunView, { method: 'GET' });
  }

  async limits(): Promise<RunnerLimits> {
    return this.request('/v1/limits', RunnerLimits, { method: 'GET' });
  }

  private async request<T>(path: string, schema: z.ZodType<T>, init: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${this.platformKey}`, accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new RunnerUnavailableError(`the runner can't be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    if (!response.ok) {
      const message = `the runner answered ${response.status} for ${init.method} ${path}: ${text.slice(0, 500)}`;
      if (response.status >= 400 && response.status < 500) throw new RunnerRefusedError(response.status, message);
      throw new RunnerUnavailableError(message);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new RunnerUnavailableError(`the runner's answer to ${init.method} ${path} is not JSON`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new RunnerUnavailableError(`the runner's answer to ${init.method} ${path} doesn't match the API: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    return parsed.data;
  }
}
