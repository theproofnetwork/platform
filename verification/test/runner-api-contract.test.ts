/**
 * The runner API as published by the Rust runner (runner/schemas/*.schema.json):
 * the test doubles used for F-005 must answer exactly like it, and the client
 * must accept every shape it allows.
 */
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { RunnerLimits, RunView } from '../src/runner-client.ts';
import { FakeRunner, runnerJob } from './f005-helpers.ts';

const schema = (name: string) => JSON.parse(readFileSync(new URL(`../../runner/schemas/${name}.schema.json`, import.meta.url), 'utf8')) as object;
// The Rust schemas carry `format: uint64`; ajv doesn't need to know it to check the shape.
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validRun = ajv.compile(schema('run'));
const validLimits = ajv.compile(schema('limits'));

function expectRun(view: unknown): void {
  expect(validRun(view), JSON.stringify(validRun.errors)).toBe(true);
  expect(RunView.safeParse(view).success).toBe(true);
}

describe('the runner API contract', () => {
  it('the fake runner answers like the published API: running, finished, infrastructure_error', async () => {
    const runner = new FakeRunner((i) => (i === 0 ? { verdict: 'passed' } : 'infrastructure_error'), { autoFinish: false });
    const a = await runner.startRun(runnerJob(1), 'k1');
    const b = await runner.startRun(runnerJob(2), 'k2');
    expectRun(a);
    runner.finish(a.id);
    runner.finish(b.id);
    expectRun(await runner.getRun(a.id));
    expectRun(await runner.getRun(b.id));
    expect(validLimits(await runner.limits())).toBe(true);
  });

  it('the client accepts the nulls the published schema allows', () => {
    const view = { id: 'r1', status: 'running', result: null, error: null };
    expectRun(view);
  });

  it('the client accepts the published limits, including the runner\'s own concurrency limit', () => {
    const limits = { vcpus: 4, memoryGb: 16, diskGb: 150, timeLimitMs: 21_600_000, maxCostCents: 120, maxConcurrentRuns: 4 };
    expect(validLimits(limits)).toBe(true);
    expect(RunnerLimits.parse(limits)).toEqual(limits);
  });
});
