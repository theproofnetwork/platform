/** The HTTP client for the runner's API (F-003, "API"), against a local stand-in server. */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { Job } from '@/lib/locators';
import { HttpRunnerClient, RunnerRefusedError, RunnerUnavailableError } from '@/server/verification/runner-client';

const hex = (char: string, length: number) => char.repeat(length);
const runnerJob = (): Job => ({
  challenge: {
    git: { repoUrl: 'https://github.com/example/c', commit: hex('a', 40), sha256: hex('1', 64) },
    module: 'C',
    theorem: 'C.main',
  },
  submission: {
    git: { repoUrl: 'https://github.com/example/s', commit: hex('b', 40), sha256: hex('2', 64) },
    module: 'S',
  },
  verifier: {
    git: { repoUrl: 'https://github.com/example/v', commit: hex('c', 40), sha256: hex('3', 64) },
    folder: 'verifiers/lean',
    image: `ghcr.io/example/lean@sha256:${hex('d', 64)}`,
  },
});

interface Seen {
  method: string;
  url: string;
  authorization: string | undefined;
  idempotencyKey: string | undefined;
  body: string;
}

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/** Starts a server that records requests and answers with `reply`. */
async function serve(
  reply: (req: Seen) => { status: number; body: string },
): Promise<{ client: HttpRunnerClient; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = createServer(async (req: IncomingMessage, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request: Seen = {
      method: req.method ?? '',
      url: req.url ?? '',
      authorization: req.headers.authorization,
      idempotencyKey: req.headers['idempotency-key'] as string | undefined,
      body,
    };
    seen.push(request);
    const { status, body: out } = reply(request);
    res.writeHead(status, { 'content-type': 'application/json' }).end(out);
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    client: new HttpRunnerClient({ baseUrl: `http://127.0.0.1:${port}/`, apiKey: 'secret-key', timeoutMs: 2_000 }),
    seen,
  };
}

const RESULT = {
  verdict: 'rejected',
  reason: 'statement_mismatch',
  message: 'differs',
  hashes: {},
  versions: { lean: 'v4.34.0' },
  logs: { 'check.log': 'x' },
  machineId: 'i-123',
  durationMs: 1000,
  costCents: 3,
  rerun: 'docker run …',
};

describe('HttpRunnerClient', () => {
  it('starts a run with the job, the idempotency key and the platform key', async () => {
    const { client, seen } = await serve(() => ({
      status: 201,
      body: JSON.stringify({ id: 'r1', status: 'waiting' }),
    }));
    const job = runnerJob();
    expect(await client.startRun(job, 'sub-1:1')).toEqual({ id: 'r1', status: 'waiting' });
    expect(seen).toEqual([
      {
        method: 'POST',
        url: '/v1/runs',
        authorization: 'Bearer secret-key',
        idempotencyKey: 'sub-1:1',
        body: JSON.stringify(job),
      },
    ]);
  });

  it('reads a finished run with its result, and the limits', async () => {
    const { client, seen } = await serve((req) =>
      req.url === '/v1/limits'
        ? {
            status: 200,
            body: JSON.stringify({
              vcpus: 4,
              memoryGb: 16,
              diskGb: 150,
              timeLimitMs: 21_600_000,
              maxCostCents: 120,
              maxConcurrentRuns: 4,
            }),
          }
        : { status: 200, body: JSON.stringify({ id: 'r/1', status: 'finished', result: RESULT }) },
    );
    expect(await client.getRun('r/1')).toEqual({ id: 'r/1', status: 'finished', result: RESULT });
    expect(seen[0]?.url).toBe('/v1/runs/r%2F1');
    expect((await client.limits()).maxCostCents).toBe(120);
  });

  it('turns 4xx into RunnerRefusedError and 5xx into RunnerUnavailableError', async () => {
    let status = 401;
    const { client } = await serve(() => ({ status, body: '{"error":{"code":"unauthorized"}}' }));
    await expect(client.limits()).rejects.toBeInstanceOf(RunnerRefusedError);
    status = 503;
    await expect(client.limits()).rejects.toBeInstanceOf(RunnerUnavailableError);
  });

  it.each([
    [405, 'method_not_allowed'],
    [413, 'payload_too_large'],
    [422, 'invalid_job'],
  ] as const)("reads the runner's error code from a %i answer (%s): refused, not retried", async (status, code) => {
    const { client } = await serve(() => ({
      status,
      body: JSON.stringify({ error: { code, message: 'nope' } }),
    }));
    const error = await client.limits().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunnerRefusedError);
    expect((error as RunnerRefusedError).code).toBe(code);
    expect((error as RunnerRefusedError).status).toBe(status);
    expect((error as Error).message).toContain(`${code}: nope`);
  });

  it('keeps a refusal without the published error shape, with no code', async () => {
    const { client } = await serve(() => ({ status: 400, body: 'bad request' }));
    const error = await client.limits().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunnerRefusedError);
    expect((error as RunnerRefusedError).code).toBeNull();
  });

  it("treats an answer that doesn't match the API as unavailable, never as a verdict", async () => {
    const { client } = await serve(() => ({
      status: 200,
      body: JSON.stringify({ id: 'r1', status: 'finished', result: { ...RESULT, verdict: 'maybe' } }),
    }));
    await expect(client.getRun('r1')).rejects.toBeInstanceOf(RunnerUnavailableError);
  });

  it('treats an unreachable runner as unavailable', async () => {
    const client = new HttpRunnerClient({ baseUrl: 'http://127.0.0.1:9', apiKey: 'k', timeoutMs: 1_000 });
    await expect(client.limits()).rejects.toBeInstanceOf(RunnerUnavailableError);
  });
});
