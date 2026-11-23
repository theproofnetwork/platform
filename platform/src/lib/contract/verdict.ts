import { upstream, type Entrypoint, type StepReport } from './index';

export type Verdict = { verdict: 'passed' | 'rejected' | 'couldnt_finish'; reason: string; message: string };

/**
 * The verdict of a run, from what nodes report. Pure and the only place that
 * decides: a node never sends a verdict.
 *
 * - Passed needs every step to have ended well and every check to accept. A manifest
 *   always has one that runs no submitted code (`untrusted`).
 * - Rejected needs positive evidence (`rejection`).
 * - Everything else couldn't finish. A run may end early, but never pass then.
 *
 * The reports must make sense (`problem`); each group's are checked when they arrive.
 */
export function decide(entry: Entrypoint, reports: StepReport[]): Verdict {
  const couldnt = (reason: string, message: string): Verdict => ({ verdict: 'couldnt_finish', reason, message });
  const rejected = rejection(entry, reports);
  if (rejected) return rejected;
  const by = byStep(reports);
  for (const step of entry.steps) {
    const r = by.get(step.name);
    if (!r) return couldnt('verifier_error', `Step "${step.name}" had no input to run on.`);
    if (r.end.kind === 'limit') {
      const reason = { memory: 'out_of_memory', time: 'timeout' }[r.end.limit as string] ?? `${r.end.limit}_limit`;
      return couldnt(reason, `Step "${step.name}" reached its ${r.end.limit} limit.`);
    }
    if (!endedWell(r)) return couldnt('verifier_error', `Step "${step.name}" failed.`);
    if (!step.check) continue;
    if (!r.verdict) return couldnt('verifier_error', `The check "${step.name}" gave no verdict.`);
    if (r.verdict.status !== 'accept') return couldnt(r.verdict.reason, r.verdict.message);
  }
  return { verdict: 'passed', reason: 'ok', message: '' };
}

/**
 * Positive evidence against a submission: a check that rejects, or a failing
 * step that the manifest says proves it wrong. Its exit code must be its own:
 * 126 and up also mean it couldn't start or was killed. It decides a run, so
 * the rest of it needn't go on.
 */
export function rejection(entry: Entrypoint, reports: StepReport[]): Verdict | null {
  const by = byStep(reports);
  for (const step of entry.steps) {
    const r = by.get(step.name);
    if (step.check && r && endedWell(r) && r.verdict?.status === 'reject') {
      return { verdict: 'rejected', reason: r.verdict.reason, message: r.verdict.message };
    }
    if (step.rejectOnFailure && r?.end.kind === 'exited' && r.end.code >= 1 && r.end.code <= 125) {
      return { verdict: 'rejected', reason: step.rejectOnFailure, message: `Step "${step.name}" failed.` };
    }
  }
  return null;
}

/**
 * Why a group's reports can't be used, given those of the groups before it.
 * That is our failure, or a hostile node's, so the group is run again.
 */
export function problem(entry: Entrypoint, group: string, earlier: StepReport[], reports: StepReport[]): string | null {
  const steps = entry.steps.filter((s) => s.group === group);
  const seen = new Set<string>();
  for (const r of reports) {
    if (seen.has(r.step)) return `step "${r.step}" was reported twice`;
    seen.add(r.step);
    if (!steps.some((s) => s.name === r.step)) return 'an unknown step was reported';
    if (r.end.kind === 'sandbox_error') return `step "${r.step}": ${r.end.message}`;
  }
  const by = byStep([...earlier, ...reports]);
  // A report with a hole in it isn't one we can judge; an early end has a reason in it.
  for (const step of steps) {
    const r = by.get(step.name);
    const ready = fed(step.inputs, by);
    if (r && !ready) return `step "${step.name}" ran without its inputs`;
    if (!r && ready) return `step "${step.name}" could have run but wasn't reported`;
    if (r && !withinLimits(step.outputs, r)) return `step "${step.name}" has outputs it may not have`;
  }
  return null;
}

/** The groups that can start now. A group none of whose steps has its inputs counts as finished. */
export function nextGroups(
  entry: Entrypoint,
  reports: StepReport[],
  finished: Iterable<string>,
  started: Iterable<string>,
): string[] {
  const over = new Set(finished);
  const begun = new Set(started);
  const by = byStep(reports);
  const ready = new Set<string>();
  for (let before = -1; before !== over.size;) {
    before = over.size;
    for (const group of new Set(entry.steps.map((s) => s.group))) {
      if (over.has(group) || begun.has(group) || ready.has(group)) continue;
      if ([...upstream(entry, group)].some((u) => !over.has(u))) continue;
      const own = new Set(entry.steps.filter((s) => s.group === group).map((s) => s.name));
      const canRun = entry.steps.some(
        (s) => s.group === group && s.inputs.every((ref) => !own.has(ref.split('.')[0])) && fed(s.inputs, by),
      );
      if (canRun) ready.add(group);
      else over.add(group);
    }
  }
  return [...ready];
}

function byStep(reports: StepReport[]): Map<string, StepReport> {
  return new Map(reports.map((r) => [r.step, r]));
}

/** Whether each of these references is there: the job's own, or an output of a step that ended well. */
function fed(inputs: string[], by: Map<string, StepReport>): boolean {
  return inputs.every((ref) => {
    const [step, output] = ref.split('.');
    const r = by.get(step);
    return step === 'job' || (r !== undefined && endedWell(r) && r.outputs.some((o) => o.name === output));
  });
}

function endedWell(r: StepReport): boolean {
  return r.end.kind === 'exited' && r.end.code === 0;
}

function withinLimits(allowed: Entrypoint['steps'][number]['outputs'], r: StepReport): boolean {
  const names = new Set(r.outputs.map((o) => o.name));
  return (
    names.size === r.outputs.length &&
    r.outputs.every((o) => allowed.some((a) => a.name === o.name && o.bytes <= a.maxBytes))
  );
}
