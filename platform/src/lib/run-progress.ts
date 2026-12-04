import { fetchGroup, upstream, type Entrypoint } from './contract';

/**
 * How far the run of a submission is (#301): each step of its verifier's entry point, in the manifest's order,
 * and whether it is done, running, queued or still to come. Pure and client-safe; `server/progress.ts` reads the
 * rows it is made of.
 *
 * A step's status:
 * - `done`: it ran and exited 0 (a check that rejects is done too: the verdict is the submission's);
 * - `failed`: it ran and ended otherwise (an error, a limit);
 * - `running`: a machine has its group now. All steps of a group are leased together and reported at its end, so
 *   every step of a running group is `running`;
 * - `queued`: its group waits for a machine;
 * - `waiting`: its group waits for earlier groups;
 * - `stalled`: it failed on our side too often, and operators were alarmed;
 * - `skipped`: the run ended without it.
 *
 * A fan-out (`forEach`) is one entry with `done` of `total` items, `total` null until the list is known. A fetch of
 * repositories is one entry, done once all of them are there.
 */
export const STEP_STATUSES = ['done', 'failed', 'running', 'queued', 'waiting', 'stalled', 'skipped'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export interface StepProgress {
  name: string;
  status: StepStatus;
  /** How many of its items ended (done or failed). */
  done: number;
  /** How many items it has: 1, the length of a fan-out's list, or null while that isn't known. */
  total: number | null;
  /** Steps that precede this one in the execution graph. */
  dependsOn?: string[];
  /** Sum of reported execution times after all of the step's items have ended. */
  durationMs?: number;
  /** Start of the oldest active lease for this step's group or items. */
  runningSince?: string;
}

export interface RunProgress {
  steps: StepProgress[];
}

/** A row of `verify.steps` as the progress needs it. */
export interface StepRow {
  name: string;
  /** How its report says it ended; null before it has one. */
  end: { kind: string; code?: number } | null;
  /** Of its job; null for a fetch, which has none. */
  job: 'queued' | 'leased' | 'done' | 'stalled' | 'cancelled' | null;
  /** Of its report's outputs that are JSON arrays, by name: their lengths (a fan-out's list). */
  lengths: Record<string, number> | null;
  ms?: number | null;
  startedAt?: string | null;
}

type Shape = Pick<Entrypoint, 'steps' | 'fetches'>;

/** The progress of a run whose status is `runStatus`, from its entry point and its `verify.steps` rows. */
export function summarize(entry: Shape, runStatus: 'running' | 'done' | 'stalled', rows: StepRow[]): RunProgress {
  const running = runStatus === 'running';
  const byName = new Map(rows.map((r) => [r.name, r]));
  // An item runs as `<step>-<index>`; names have no `-` of their own.
  const itemsOf = (name: string) => rows.filter((r) => r.name.startsWith(`${name}-`));

  const statusOf = (r: StepRow): StepStatus => {
    if (r.end) return r.end.kind === 'exited' && r.end.code === 0 ? 'done' : 'failed';
    if (r.job === 'stalled') return 'stalled';
    if (!running) return 'skipped';
    if (r.job === null || r.job === 'leased') return 'running';
    return r.job === 'queued' ? 'queued' : 'skipped';
  };

  const entryOf = (name: string, found: StepRow[], total: number | null): StepProgress => {
    const statuses = found.map(statusOf);
    const missing = total === null ? (found.length === 0 ? 1 : 0) : Math.max(0, total - found.length);
    statuses.push(...Array<StepStatus>(missing).fill(running ? 'waiting' : 'skipped'));
    const done = statuses.filter((s) => s === 'done' || s === 'failed').length;
    const any = (s: StepStatus) => statuses.includes(s);
    const status: StepStatus = any('failed')
      ? 'failed'
      : any('running')
        ? 'running'
        : any('stalled')
          ? 'stalled'
          : any('queued')
            ? 'queued'
            : total !== null && statuses.every((s) => s === 'done')
              ? 'done'
              : any('waiting')
                ? 'waiting'
                : 'skipped';
    const measured = found.flatMap((row) => (row.end && row.ms != null ? [row.ms] : []));
    const runningSince = found
      .flatMap((row) => (statusOf(row) === 'running' && row.startedAt ? [row.startedAt] : []))
      .sort()[0];
    return {
      name,
      status,
      done,
      total,
      ...(done > 0 &&
        done === measured.length &&
        (status === 'done' || status === 'failed') && {
          durationMs: measured.reduce((sum, duration) => sum + duration, 0),
        }),
      ...(runningSince && { runningSince }),
    };
  };

  const out: StepProgress[] = [];
  const fetchesAfter = (maker: string) => {
    for (const f of entry.fetches ?? []) {
      if (f.list.split('.')[0] !== maker) continue;
      const lock = byName.get(f.name);
      out.push(entryOf(f.name, lock ? [lock] : [], 1));
    }
  };
  for (const step of entry.steps) {
    if (step.forEach) {
      const [from, output] = step.forEach.list.split('.');
      const total = byName.get(from)?.lengths?.[output] ?? null;
      out.push(entryOf(step.name, itemsOf(step.name), total));
    } else {
      const row = byName.get(step.name);
      out.push(entryOf(step.name, row ? [row] : [], 1));
    }
    fetchesAfter(step.name);
  }
  const groups = new Map<string, string[]>();
  for (const step of entry.steps) {
    const own = groups.get(step.group) ?? [];
    own.push(step.name);
    groups.set(step.group, own);
  }
  for (const fetch of entry.fetches ?? []) groups.set(fetchGroup(fetch.name), [fetch.name]);
  const byStep = new Map(out.map((step) => [step.name, step]));
  for (const [group, names] of groups) {
    const before = [...upstream(entry, group)].flatMap((dependency) => groups.get(dependency)?.at(-1) ?? []);
    for (const [i, name] of names.entries()) {
      // A leased group starts once all its upstream groups have finished, then runs its own steps in order.
      byStep.get(name)!.dependsOn = i === 0 ? before : [names[i - 1]];
    }
  }
  return { steps: out };
}

/**
 * What a pending submission's run does now, for a list's status cell: the first running step, else the first
 * queued one, with its place among the steps. Null when neither is there (nothing started, or it is over).
 */
export function currentStep(progress: RunProgress | null | undefined) {
  if (!progress) return null;
  const { steps } = progress;
  const at = [steps.findIndex((s) => s.status === 'running'), steps.findIndex((s) => s.status === 'queued')].find(
    (i) => i >= 0,
  );
  if (at === undefined) return null;
  return { step: steps[at], index: at + 1, of: steps.length };
}

/** `running build (3/10), step 2 of 4` or `queued for check, step 3 of 4`, or null: see `currentStep`. */
export function currentStepText(progress: RunProgress | null | undefined): string | null {
  const now = currentStep(progress);
  if (!now) return null;
  const { step, index, of } = now;
  const items = step.total !== 1 ? ` (${step.done}/${step.total ?? '?'})` : '';
  return `${step.status === 'running' ? 'running' : 'queued for'} ${step.name}${items}, step ${index} of ${of}`;
}

/** A step's status in words, for the submission's page. */
export const STEP_STATUS_LABEL: Record<StepStatus, string> = {
  done: 'done',
  failed: 'failed',
  running: 'running',
  queued: 'waiting for a machine',
  waiting: 'to come',
  stalled: 'stalled (on our side)',
  skipped: 'not run',
};
