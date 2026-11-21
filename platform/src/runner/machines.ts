/**
 * The provider interface (ai-notes/architecture.md, "Runner, independent of
 * the provider"). Each cloud is one adapter behind it; the service never
 * talks to a cloud directly.
 */
import type { MachineSpec } from './contract.ts';

export type Step = 'prepare' | 'check';

/** `prepare` may reach git hosts only; `check` gets no network at all (F-003). */
export type NetworkPolicy = 'git-hosts-only' | 'none';

export function networkFor(step: Step): NetworkPolicy {
  return step === 'prepare' ? 'git-hosts-only' : 'none';
}

export interface StepResult {
  exitCode: number;
  timedOut: boolean;
  outOfMemory: boolean;
}

export interface StepOutput {
  /** The raw content of `/out/verdict.json`, or null when the file is missing. */
  verdictJson: string | null;
  /** Files under `/out/logs/`, by relative path. */
  logs: Record<string, string>;
}

/** One fresh machine. Used for exactly one run, then destroyed. */
export interface Machine {
  readonly id: string;
  /** Runs one verifier step. `timeoutMs` is what is left of the run's time limit. */
  runStep(step: Step, image: string, jobJson: string, timeoutMs: number): Promise<StepResult>;
  readOutput(): Promise<StepOutput>;
}

/**
 * How well an adapter isolates a run. Only `vm` (its own kernel, provider
 * firewall) may run untrusted submissions; `none` exists for development
 * against trusted test verifiers.
 */
export type Isolation = 'vm' | 'none';

export interface MachineProvider {
  readonly name: string;
  readonly isolation: Isolation;
  /** Creates a fresh machine. Throws InfrastructureError when it can't. */
  create(spec: MachineSpec): Promise<Machine>;
  /** Destroys a machine. Must be safe to call twice. */
  destroy(machineId: string): Promise<void>;
  /** Ids of machines this provider still has, for the sweeper and F-003-AC11. */
  listMachines(): Promise<string[]>;
  /** The most a run with this time limit can cost, in budget units. */
  maxCost(timeLimitMs: number): number;
  /** What a run that took `durationMs` actually cost, in budget units. */
  cost(durationMs: number): number;
}

/**
 * A failure on our side: a machine didn't start, a connection dropped.
 * Retried by the service and never reported as the prover's verdict (F-003).
 */
export class InfrastructureError extends Error {
  override readonly name = 'InfrastructureError';
}
