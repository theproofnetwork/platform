/**
 * The exact `docker run` invocations for the two verifier steps. Shared by
 * the local Docker adapter and the published re-run command, so the command
 * a person runs locally is the command the runner ran (F-003-AC7).
 */
import { MACHINE, jobFileContent, type Job } from './contract.ts';
import type { Step } from './machines.ts';

export interface StepDirs {
  inDir: string;
  workDir: string;
  outDir: string;
}

export interface DockerRunOptions {
  /** Name the container, so it can be inspected (out of memory?) and removed afterwards. */
  containerName?: string;
  /** Remove the container when it exits (`--rm`). */
  remove?: boolean;
  /** Run as this `uid:gid`, so files in the mounted folders belong to the caller (local adapter only). */
  user?: string;
  /** Memory limit in GB. Defaults to the fixed machine; lower only in tests. */
  memoryGb?: number;
}

/** Arguments after `docker`, for one step. Passed as an array, never through a shell. */
export function dockerRunArgs(step: Step, image: string, dirs: StepDirs, options: DockerRunOptions = {}): string[] {
  const args = ['run'];
  if (options.remove) args.push('--rm');
  if (options.containerName) args.push('--name', options.containerName);
  if (options.user) args.push('--user', options.user);
  const memory = `${options.memoryGb ?? MACHINE.memoryGb}g`;
  args.push('--cpus', String(MACHINE.vcpus), '--memory', memory, '--memory-swap', memory);
  if (step === 'prepare') {
    args.push('-v', `${dirs.inDir}:/in:ro`, '-v', `${dirs.workDir}:/work`);
  } else {
    args.push('--network', 'none', '-v', `${dirs.workDir}:/work:ro`, '-v', `${dirs.outDir}:/out`);
  }
  args.push(image, step);
  return args;
}

const HEREDOC = 'PROOFEXCHANGE_JOB';

/**
 * A shell script that repeats a run on any machine with Docker. The job JSON
 * is a single line (see jobFileContent) and the heredoc is quoted, so nothing
 * in it is expanded by the shell; the image and the paths are validated or fixed.
 *
 * Locally, `prepare` uses Docker's normal network. Only the runner's machines
 * restrict it to git hosts.
 */
export function rerunScript(job: Job): string {
  const dirs: StepDirs = { inDir: '"$PWD/in"', workDir: '"$PWD/work"', outDir: '"$PWD/out"' };
  const step = (s: Step) => ['docker', ...dockerRunArgs(s, job.verifier.image, dirs, { remove: true })].join(' ');
  return [
    'mkdir -p in work out',
    `cat > in/job.json <<'${HEREDOC}'`,
    jobFileContent(job),
    HEREDOC,
    step('prepare'),
    step('check'),
    'cat out/verdict.json',
  ].join('\n');
}
