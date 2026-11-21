/**
 * Runs the F-003 contract for real, with the local Docker adapter and the
 * fake verifier image in test/fixtures/fake-verifier. Skipped where Docker
 * isn't usable (e.g. sandboxes without access to the daemon).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DockerProvider } from '../src/adapters/docker.ts';
import { MemoryAlarms } from '../src/alarms.ts';
import { MonthlyBudget } from '../src/budget.ts';
import { InMemoryEvidenceStore } from '../src/evidence.ts';
import { TrustingHasher } from '../src/locators.ts';
import { runOnce } from '../src/run-once.ts';
import { VerificationService } from '../src/service.ts';
import { InMemorySubmissionStore } from '../src/store.ts';
import { makeJob } from './helpers.ts';

const dockerUsable = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const FIXTURE = join(import.meta.dirname, 'fixtures', 'fake-verifier');

let image = '';
const job = (module: string) => {
  const j = makeJob({ submissionModule: module });
  j.verifier.image = image;
  return j;
};

describe.skipIf(!dockerUsable)('local Docker adapter with the fake verifier', () => {
  let root = '';

  beforeAll(async () => {
    execFileSync('docker', ['build', '-q', '-t', 'proofexchange/fake-verifier:test', FIXTURE], { stdio: 'ignore' });
    image = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', 'proofexchange/fake-verifier:test']).toString().trim();
    root = await mkdtemp(join(tmpdir(), 'pxr-test-'));
  }, 300_000);

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  const provider = () => new DockerProvider({ root });

  it('a passing and a rejecting verifier give their verdicts', async () => {
    expect(await runOnce(job('Pass'), provider())).toMatchObject({ verdict: 'passed', reason: 'ok' });
    const rejected = await runOnce(job('Reject'), provider());
    expect(rejected).toMatchObject({ verdict: 'rejected', reason: 'statement_mismatch' });
    expect(rejected.logs['check.log']).toContain('checking module Reject');
  }, 60_000);

  it.each(['Crash', 'NoVerdict', 'Garbage'])('F-003-AC12: a verifier that does "%s" gives couldnt_finish / verifier_error', async (module) => {
    expect(await runOnce(job(module), provider())).toMatchObject({ verdict: 'couldnt_finish', reason: 'verifier_error' });
  }, 60_000);

  it('F-003-AC4: a check that runs past the time limit ends as couldnt_finish / timeout', async () => {
    const result = await runOnce(job('Sleep'), provider(), { timeLimitMs: 5_000 });
    expect(result).toMatchObject({ verdict: 'couldnt_finish', reason: 'timeout' });
    expect(result.durationMs).toBeLessThan(30_000);
  }, 60_000);

  it('F-003-AC3 (check step): check runs without any network', async () => {
    expect(await runOnce(job('NetProbe'), provider())).toMatchObject({ verdict: 'passed', message: 'no network in check' });
  }, 60_000);

  it('F-003-AC11: afterwards no machine folder and no container is left', async () => {
    const p = provider();
    await runOnce(job('Reject'), p);
    expect(await p.listMachines()).toEqual([]);
    const containers = execFileSync('docker', ['ps', '-a', '--filter', 'name=pxr-', '--format', '{{.Names}}']).toString().trim();
    expect(containers).toBe('');
  }, 60_000);

  it('F-003-AC7: running the published re-run script gives the same verdict', async () => {
    const evidence = new InMemoryEvidenceStore();
    const clockStart = Date.now();
    const service = new VerificationService(
      { provider: provider(), hasher: new TrustingHasher(), store: new InMemorySubmissionStore(), budget: new MonthlyBudget(0, () => clockStart), evidence, alarms: new MemoryAlarms() },
      { allowUnisolated: true },
    );
    const { id } = await service.submit(job('Reject'));
    await service.processQueue();
    const result = (await service.get(id))!.result!;
    expect(result.verdict).toBe('rejected');

    const dir = await mkdtemp(join(root, 'rerun-'));
    const script = evidence.records.get(result.evidenceUrl)!.rerun;
    execFileSync('bash', ['-c', script], { cwd: dir, stdio: 'ignore' });
    const rerun = JSON.parse(await readFile(join(dir, 'out', 'verdict.json'), 'utf8'));
    expect(rerun).toMatchObject({ verdict: result.verdict, reason: result.reason });

    // The script's containers ran as root, so clean their files up from inside a container.
    execFileSync('docker', ['run', '--rm', '--entrypoint', 'sh', '-v', `${dir}:/d`, image, '-c', 'rm -rf /d/in /d/work /d/out']);
    expect(existsSync(join(dir, 'out'))).toBe(false);
  }, 120_000);
});
