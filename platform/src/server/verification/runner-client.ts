import type { z } from 'zod';
import type { Job } from '@/lib/locators';
import { RunnerErrorBody, RunnerLimits, RunView, type RunnerErrorCode } from '@/lib/runner';

/**
 * The runner's HTTP API (F-003): start a run, look at a run, ask for the
 * limits. Verification only talks to the runner through `RunnerClient`.
 */
export interface RunnerClient {
  /** Starts a run, or returns the run already started with this idempotency key. */
  startRun(job: Job, idempotencyKey: string): Promise<RunView>;
  getRun(id: string): Promise<RunView>;
  limits(): Promise<RunnerLimits>;
}

/** The runner couldn't be reached or failed on its side (5xx, a malformed answer). Verification tries later. */
export class RunnerUnavailableError extends Error {
  override readonly name = 'RunnerUnavailableError';
}

/**
 * The runner refused a request (4xx: wrong key, a job it doesn't accept, a
 * request it doesn't allow or that is too large). Trying again won't help;
 * verification stalls the submission and raises an alarm. `code` is the
 * runner's error code, or null when the answer didn't carry one.
 */
export class RunnerRefusedError extends Error {
  override readonly name = 'RunnerRefusedError';
  readonly status: number;
  readonly code: RunnerErrorCode | null;

  constructor(status: number, message: string, code: RunnerErrorCode | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The error code and message from a runner's error answer, when it has the published shape. */
function errorOf(text: string): { code: RunnerErrorCode; message: string } | null {
  try {
    const parsed = RunnerErrorBody.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.error : null;
  } catch {
    return null;
  }
}

export interface HttpRunnerClientOptions {
  /** e.g. `http://runner:8080`; paths are appended (`/v1/runs`). */
  baseUrl: string;
  /** The platform's key; every request carries it. */
  apiKey: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class HttpRunnerClient implements RunnerClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(options: HttpRunnerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetch = options.fetch ?? fetch;
  }

  startRun(job: Job, idempotencyKey: string): Promise<RunView> {
    return this.request('/v1/runs', RunView, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      body: JSON.stringify(job),
    });
  }

  getRun(id: string): Promise<RunView> {
    return this.request(`/v1/runs/${encodeURIComponent(id)}`, RunView, { method: 'GET' });
  }

  limits(): Promise<RunnerLimits> {
    return this.request('/v1/limits', RunnerLimits, { method: 'GET' });
  }

  private async request<T>(path: string, schema: z.ZodType<T>, init: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          authorization: `Bearer ${this.apiKey}`,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new RunnerUnavailableError(
        `the runner can't be reached: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const text = await response.text();
    if (!response.ok) {
      const error = errorOf(text);
      const detail = error ? `${error.code}: ${error.message}` : text;
      const message = `the runner answered ${response.status} to ${init.method} ${path}: ${detail.slice(0, 500)}`;
      if (response.status >= 400 && response.status < 500) {
        throw new RunnerRefusedError(response.status, message, error?.code ?? null);
      }
      throw new RunnerUnavailableError(message);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new RunnerUnavailableError(`the runner's answer to ${init.method} ${path} is not JSON`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new RunnerUnavailableError(
        `the runner's answer to ${init.method} ${path} doesn't match its API: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      );
    }
    return parsed.data;
  }
}
