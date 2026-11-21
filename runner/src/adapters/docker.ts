/**
 * A machine provider on the local Docker daemon, for development and tests.
 *
 * Isolation is `none`: containers share the host kernel and `prepare` isn't
 * limited to git hosts. The service refuses it unless `allowUnisolated` is set,
 * so it only ever runs trusted test verifiers. Real submissions need a VM
 * adapter (AWS first).
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { MachineSpec } from '../contract.ts';
import { dockerRunArgs } from '../docker-commands.ts';
import { InfrastructureError, type Isolation, type Machine, type MachineProvider, type Step, type StepOutput, type StepResult } from '../machines.ts';

export interface DockerProviderOptions {
  /** Where machine folders are created. Defaults to the OS temp folder. */
  root?: string;
  /** Price per machine hour in cents, for the budget. Local runs cost nothing by default. */
  centsPerHour?: number;
  /** Memory limit in GB; lower than the fixed machine only in tests. */
  memoryGb?: number;
  docker?: string;
}

/** Logs larger than this are cut, so a chatty verifier can't fill memory. */
const MAX_LOG_BYTES = 1_000_000;

export class DockerProvider implements MachineProvider {
  readonly name = 'docker-local';
  readonly isolation: Isolation = 'none';
  private readonly root: string;
  private readonly centsPerHour: number;
  private readonly memoryGb: number | undefined;
  private readonly docker: string;
  private readonly machines = new Map<string, string>();

  constructor(options: DockerProviderOptions = {}) {
    this.root = options.root ?? tmpdir();
    this.centsPerHour = options.centsPerHour ?? 0;
    this.memoryGb = options.memoryGb;
    this.docker = options.docker ?? 'docker';
  }

  async create(_spec: MachineSpec): Promise<Machine> {
    let dir: string;
    try {
      dir = await mkdtemp(join(this.root, 'pxr-'));
      await Promise.all(['in', 'work', 'out', 'out/logs'].map((d) => mkdir(join(dir, d), { recursive: true })));
    } catch (error) {
      throw new InfrastructureError(`could not prepare a local machine folder: ${String(error)}`);
    }
    const id = dir.slice(dir.lastIndexOf('pxr-'));
    this.machines.set(id, dir);
    return new DockerMachine(id, dir, this.docker, this.memoryGb);
  }

  async destroy(machineId: string): Promise<void> {
    const dir = this.machines.get(machineId);
    if (dir === undefined) return;
    await Promise.all((['prepare', 'check'] as const).map((step) => run(this.docker, ['rm', '-f', `${machineId}-${step}`])));
    await rm(dir, { recursive: true, force: true });
    this.machines.delete(machineId);
  }

  async listMachines(): Promise<string[]> {
    return [...this.machines.keys()];
  }

  maxCost(timeLimitMs: number): number {
    return Math.ceil((this.centsPerHour * timeLimitMs) / 3_600_000);
  }

  cost(durationMs: number): number {
    return Math.ceil((this.centsPerHour * durationMs) / 3_600_000);
  }
}

class DockerMachine implements Machine {
  readonly id: string;
  private readonly dir: string;
  private readonly docker: string;
  private readonly memoryGb: number | undefined;
  private readonly runnerLogs: Record<string, string> = {};

  constructor(id: string, dir: string, docker: string, memoryGb: number | undefined) {
    this.id = id;
    this.dir = dir;
    this.docker = docker;
    this.memoryGb = memoryGb;
  }

  async runStep(step: Step, image: string, jobJson: string, timeoutMs: number): Promise<StepResult> {
    if (step === 'prepare') await writeFile(join(this.dir, 'in', 'job.json'), jobJson);
    const name = `${this.id}-${step}`;
    const dirs = { inDir: join(this.dir, 'in'), workDir: join(this.dir, 'work'), outDir: join(this.dir, 'out') };
    const options: Parameters<typeof dockerRunArgs>[3] = { containerName: name, user: currentUser() };
    if (this.memoryGb !== undefined) options.memoryGb = this.memoryGb;
    const args = dockerRunArgs(step, image, dirs, options);

    const result = await run(this.docker, args, timeoutMs, () => run(this.docker, ['kill', name]));
    this.runnerLogs[`runner/${step}.log`] = truncate(result.output);
    if (result.spawnError) throw new InfrastructureError(`could not start docker: ${result.spawnError}`);

    const inspect = await run(this.docker, ['inspect', '--format', '{{.State.OOMKilled}}', name]);
    await run(this.docker, ['rm', '-f', name]);
    // Docker itself failing to create the container (125) is our problem, not the verifier's.
    if (result.exitCode === 125 && !result.timedOut) throw new InfrastructureError(`docker could not run the ${step} container: ${truncate(result.output, 500)}`);
    return {
      exitCode: result.exitCode ?? -1,
      timedOut: result.timedOut,
      outOfMemory: inspect.output.trim() === 'true',
    };
  }

  async readOutput(): Promise<StepOutput> {
    const out = join(this.dir, 'out');
    const verdictJson = await readFile(join(out, 'verdict.json'), 'utf8').then(
      (text) => text,
      () => null,
    );
    const logs: Record<string, string> = { ...this.runnerLogs };
    for (const path of await listFiles(join(out, 'logs'))) {
      logs[relative(join(out, 'logs'), path)] = truncate(await readFile(path, 'utf8'));
    }
    return { verdictJson, logs };
  }
}

interface ProcessResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  spawnError: string | null;
}

/** Runs a command without a shell. On timeout, calls `onTimeout` (e.g. docker kill) and reports it. */
function run(command: string, args: string[], timeoutMs?: number, onTimeout?: () => Promise<unknown>): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let spawnError: string | null = null;
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const collect = (chunk: Buffer) => {
      if (output.length < MAX_LOG_BYTES) output += chunk.toString('utf8');
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            void onTimeout?.();
          }, Math.max(0, timeoutMs));
    child.on('error', (error) => {
      spawnError = error.message;
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ exitCode: code, output, timedOut, spawnError });
    });
  });
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(path)));
    else if (entry.isFile() && (await stat(path)).size <= MAX_LOG_BYTES * 10) files.push(path);
  }
  return files;
}

function truncate(text: string, max = MAX_LOG_BYTES): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[truncated]`;
}

function currentUser(): string | undefined {
  return typeof process.getuid === 'function' && typeof process.getgid === 'function' ? `${process.getuid()}:${process.getgid()}` : undefined;
}
