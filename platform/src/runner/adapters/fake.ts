/**
 * An in-process machine provider for tests. Each run follows a scripted
 * behavior, so every case in F-003 can be produced without a cloud or Docker.
 */
import type { MachineSpec, VerdictFile } from '../contract.ts';
import { InfrastructureError, type Isolation, type Machine, type MachineProvider, type Step, type StepOutput, type StepResult } from '../machines.ts';

export type FakeBehavior =
  /** `check` exits 0 and writes this verdict. */
  | { kind: 'verdict'; verdict: VerdictFile; durationMs?: number }
  /** `check` exits with `exitCode` and leaves this raw verdict file (or none). */
  | { kind: 'raw'; verdictJson: string | null; exitCode: number }
  | { kind: 'timeout'; step: Step }
  | { kind: 'out_of_memory'; step: Step }
  /** A failure on our side, at machine creation or during a step. */
  | { kind: 'infrastructure'; at: 'create' | Step };

/** Picks the behavior for the n-th machine created (0-based). */
export type FakeScript = (runIndex: number) => FakeBehavior;

export interface StepCall {
  machineId: string;
  step: Step;
  image: string;
  jobJson: string;
}

export interface FakeProviderOptions {
  isolation?: Isolation;
  /** Price per machine hour, in cents. */
  centsPerHour?: number;
  /** Simulated time: each step advances this clock. */
  clock?: FakeClock;
  /** Make destroy fail for these machine ids (to test the sweeper). */
  failDestroy?: Set<string>;
}

export class FakeClock {
  ms: number;

  constructor(startMs = Date.UTC(2026, 10, 1)) {
    this.ms = startMs;
  }

  now = (): number => this.ms;

  advance(ms: number): void {
    this.ms += ms;
  }
}

export class FakeProvider implements MachineProvider {
  readonly name = 'fake';
  readonly isolation: Isolation;
  readonly calls: StepCall[] = [];
  readonly created: string[] = [];
  readonly clock: FakeClock;
  private readonly live = new Set<string>();
  private readonly script: FakeScript;
  private readonly centsPerHour: number;
  private readonly failDestroy: Set<string>;
  private runIndex = 0;

  constructor(script: FakeScript, options: FakeProviderOptions = {}) {
    this.script = script;
    this.isolation = options.isolation ?? 'vm';
    this.centsPerHour = options.centsPerHour ?? 20;
    this.clock = options.clock ?? new FakeClock();
    this.failDestroy = options.failDestroy ?? new Set();
  }

  async create(_spec: MachineSpec): Promise<Machine> {
    const index = this.runIndex++;
    const behavior = this.script(index);
    if (behavior.kind === 'infrastructure' && behavior.at === 'create') {
      throw new InfrastructureError(`simulated: machine ${index} failed to start`);
    }
    const id = `fake-${index}`;
    this.created.push(id);
    this.live.add(id);
    return new FakeMachine(id, behavior, this);
  }

  async destroy(machineId: string): Promise<void> {
    if (this.failDestroy.has(machineId)) {
      this.failDestroy.delete(machineId);
      throw new InfrastructureError(`simulated: could not destroy ${machineId}`);
    }
    this.live.delete(machineId);
  }

  async listMachines(): Promise<string[]> {
    return [...this.live];
  }

  maxCost(timeLimitMs: number): number {
    return Math.ceil((this.centsPerHour * timeLimitMs) / 3_600_000);
  }

  cost(durationMs: number): number {
    return Math.ceil((this.centsPerHour * durationMs) / 3_600_000);
  }
}

class FakeMachine implements Machine {
  readonly id: string;
  private readonly behavior: FakeBehavior;
  private readonly provider: FakeProvider;
  private output: StepOutput = { verdictJson: null, logs: {} };

  constructor(id: string, behavior: FakeBehavior, provider: FakeProvider) {
    this.id = id;
    this.behavior = behavior;
    this.provider = provider;
  }

  async runStep(step: Step, image: string, jobJson: string, timeoutMs: number): Promise<StepResult> {
    this.provider.calls.push({ machineId: this.id, step, image, jobJson });
    const b = this.behavior;
    if (b.kind === 'infrastructure' && b.at === step) throw new InfrastructureError(`simulated: connection to ${this.id} dropped`);
    if (b.kind === 'timeout' && b.step === step) {
      this.provider.clock.advance(timeoutMs);
      return { exitCode: 137, timedOut: true, outOfMemory: false };
    }
    if (b.kind === 'out_of_memory' && b.step === step) {
      this.provider.clock.advance(60_000);
      return { exitCode: 137, timedOut: false, outOfMemory: true };
    }
    this.provider.clock.advance(step === 'prepare' ? 60_000 : b.kind === 'verdict' ? (b.durationMs ?? 600_000) : 60_000);
    this.output.logs[`${step}.log`] = `${step} ran on ${this.id}`;
    if (step === 'check') {
      if (b.kind === 'verdict') {
        this.output.verdictJson = JSON.stringify(b.verdict);
        return { exitCode: 0, timedOut: false, outOfMemory: false };
      }
      if (b.kind === 'raw') {
        this.output.verdictJson = b.verdictJson;
        return { exitCode: b.exitCode, timedOut: false, outOfMemory: false };
      }
    }
    return { exitCode: 0, timedOut: false, outOfMemory: false };
  }

  async readOutput(): Promise<StepOutput> {
    return structuredClone(this.output);
  }
}
