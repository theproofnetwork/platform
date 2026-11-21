import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { FakeProvider, type FakeBehavior } from '../../src/runner/adapters/fake.ts';
import { MACHINE } from '../../src/runner/contract.ts';
import { runOnce } from '../../src/runner/run-once.ts';
import { makeJob, pass } from './helpers.ts';

const run = async (behavior: FakeBehavior) => {
  const provider = new FakeProvider(() => behavior);
  const result = await runOnce(makeJob(), provider, { now: provider.clock.now });
  return { result, provider };
};

describe('F-003 running', () => {
  it('runs prepare, then check, on one machine, with the job as input', async () => {
    const { result, provider } = await run(pass());
    expect(result.verdict).toBe('passed');
    expect(provider.calls.map((c) => c.step)).toEqual(['prepare', 'check']);
    expect(new Set(provider.calls.map((c) => c.machineId)).size).toBe(1);
    expect(JSON.parse(provider.calls[0]!.jobJson)).toEqual({ challenge: makeJob().challenge, submission: makeJob().submission });
  });
});

describe('F-003-AC4', () => {
  it.each(['prepare', 'check'] as const)('a timeout in %s ends as couldnt_finish / timeout', async (step) => {
    const { result } = await run({ kind: 'timeout', step });
    expect(result).toMatchObject({ verdict: 'couldnt_finish', reason: 'timeout' });
  });

  it.each(['prepare', 'check'] as const)('running out of memory in %s ends as couldnt_finish / out_of_memory', async (step) => {
    const { result } = await run({ kind: 'out_of_memory', step });
    expect(result).toMatchObject({ verdict: 'couldnt_finish', reason: 'out_of_memory' });
  });

  it('check only gets what is left of the 6-hour limit after prepare', async () => {
    const { provider } = await run({ kind: 'timeout', step: 'check' });
    // prepare took 1 minute in the fake, so check timed out after the remaining time.
    expect(provider.clock.ms - Date.UTC(2026, 10, 1)).toBe(MACHINE.timeLimitMs);
  });
});

describe('F-003-AC11', () => {
  it.each<[string, FakeBehavior]>([
    ['a pass', pass()],
    ['a timeout', { kind: 'timeout', step: 'check' }],
    ['a crash', { kind: 'raw', verdictJson: null, exitCode: 2 }],
  ])('the machine no longer exists after %s', async (_name, behavior) => {
    const { provider } = await run(behavior);
    expect(provider.created).toHaveLength(1);
    expect(await provider.listMachines()).toEqual([]);
  });

  it('the machine is destroyed even when the connection drops mid-run', async () => {
    const provider = new FakeProvider(() => ({ kind: 'infrastructure', at: 'check' }));
    await expect(runOnce(makeJob(), provider)).rejects.toThrow('connection');
    expect(await provider.listMachines()).toEqual([]);
  });
});

describe('F-003-AC12', () => {
  it.each<[string, string | null, number]>([
    ['crashes', null, 3],
    ['writes no verdict.json', null, 0],
    ['writes invalid JSON', '{"verdict": ', 0],
    ['writes JSON that breaks the contract', JSON.stringify({ verdict: 'rejected' }), 0],
    ['writes an unknown verdict', JSON.stringify({ verdict: 'maybe', reason: 'x', message: '', hashes: {}, versions: {} }), 0],
    ['writes a valid rejection but crashes', JSON.stringify({ verdict: 'rejected', reason: 'x', message: '', hashes: {}, versions: {} }), 1],
  ])('a verifier that %s gives couldnt_finish / verifier_error', async (_name, verdictJson, exitCode) => {
    const { result } = await run({ kind: 'raw', verdictJson, exitCode });
    expect(result).toMatchObject({ verdict: 'couldnt_finish', reason: 'verifier_error' });
  });

  it('only a well-formed verdict file with exit code 0 can ever produce "rejected"', async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(fc.string(), { nil: null }), fc.integer({ min: 1, max: 255 }), async (raw, exitCode) => {
        const { result } = await run({ kind: 'raw', verdictJson: raw, exitCode });
        expect(result.verdict).not.toBe('rejected');
      }),
    );
  });
});
