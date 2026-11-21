/**
 * One run of a verifier on one fresh machine (F-003, "Running", and the
 * runner's own rules in "Verifier contract").
 */
import { MACHINE, RUNNER_REASONS, VerdictFile, jobFileContent, type Job, type Verdict } from './contract.ts';
import type { MachineProvider, StepResult } from './machines.ts';

export interface RunResult {
  machineId: string;
  verdict: Verdict;
  reason: string;
  message: string;
  hashes: Record<string, string>;
  versions: Record<string, string>;
  logs: Record<string, string>;
  durationMs: number;
}

export interface RunOptions {
  now?: () => number;
  timeLimitMs?: number;
  /** Called when a machine couldn't be destroyed; the sweeper removes it later. */
  onDestroyFailed?: (machineId: string, error: unknown) => void;
}

type Outcome = Pick<RunResult, 'verdict' | 'reason' | 'message'> & Partial<Pick<RunResult, 'hashes' | 'versions'>>;

/**
 * Runs `prepare`, then `check`, and turns what happened into a result.
 * The machine is destroyed afterwards, whatever happened (F-003-AC11).
 *
 * Throws InfrastructureError for failures on our side. Everything the
 * verifier itself does, including crashing, ends in a result.
 */
export async function runOnce(job: Job, provider: MachineProvider, options: RunOptions = {}): Promise<RunResult> {
  const now = options.now ?? Date.now;
  const timeLimitMs = options.timeLimitMs ?? MACHINE.timeLimitMs;
  const started = now();
  const machine = await provider.create(MACHINE);
  try {
    const jobJson = jobFileContent(job);
    const image = job.verifier.image;
    const finish = async (outcome: Outcome): Promise<RunResult> => ({
      machineId: machine.id,
      hashes: {},
      versions: {},
      ...outcome,
      logs: (await machine.readOutput()).logs,
      durationMs: now() - started,
    });

    const prepared = await machine.runStep('prepare', image, jobJson, timeLimitMs);
    const prepareProblem = limitOrCrash(prepared, 'prepare');
    if (prepareProblem) return await finish(prepareProblem);

    const remaining = timeLimitMs - (now() - started);
    if (remaining <= 0) return await finish(timedOut('prepare'));

    const checked = await machine.runStep('check', image, jobJson, remaining);
    const checkProblem = limitOrCrash(checked, 'check');
    if (checkProblem) return await finish(checkProblem);

    const parsed = parseVerdict((await machine.readOutput()).verdictJson);
    return await finish(parsed);
  } finally {
    // A failed destroy must not turn a finished run into a failure: report it
    // and let the sweeper remove the machine (F-003-AC11).
    try {
      await provider.destroy(machine.id);
    } catch (error) {
      options.onDestroyFailed?.(machine.id, error);
    }
  }
}

function timedOut(step: string): Outcome {
  return { verdict: 'couldnt_finish', reason: RUNNER_REASONS.timeout, message: `${step} exceeded the time limit.` };
}

/** Limits first, then crashes. Null when the step ended normally. */
function limitOrCrash(step: StepResult, name: 'prepare' | 'check'): Outcome | null {
  if (step.timedOut) return timedOut(name);
  if (step.outOfMemory) {
    return { verdict: 'couldnt_finish', reason: RUNNER_REASONS.outOfMemory, message: `${name} exceeded the memory limit.` };
  }
  if (step.exitCode !== 0) {
    return { verdict: 'couldnt_finish', reason: RUNNER_REASONS.verifierError, message: `${name} exited with code ${step.exitCode}.` };
  }
  return null;
}

/** A missing or invalid verdict file is the verifier's error, never a rejection (F-003-AC12). */
function parseVerdict(raw: string | null): Outcome {
  const verifierError = (message: string): Outcome => ({ verdict: 'couldnt_finish', reason: RUNNER_REASONS.verifierError, message });
  if (raw === null) return verifierError('check wrote no /out/verdict.json.');
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return verifierError('/out/verdict.json is not valid JSON.');
  }
  const result = VerdictFile.safeParse(json);
  if (!result.success) {
    return verifierError(`/out/verdict.json breaks the contract: ${result.error.issues[0]?.message ?? 'invalid'}.`);
  }
  const { verdict, reason, message, hashes, versions } = result.data;
  return { verdict, reason, message, hashes, versions };
}
