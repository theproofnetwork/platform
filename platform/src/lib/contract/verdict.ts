import type { Manifest, Report, StepReport } from './index';

export type Verdict = { verdict: 'passed' | 'rejected' | 'couldnt_finish'; reason: string; message: string };
/** `infrastructure`: our failure, so the job is run again. */
export type Decision = Verdict | { verdict: 'infrastructure'; message: string };

/**
 * The verdict of a run, from what a node reports. Pure and the only place
 * that decides: a node never sends a verdict.
 *
 * - Passed needs every step to have ended well and every check to accept. A manifest
 *   always has one that runs no submitted code (`untrusted`).
 * - Rejected needs positive evidence: a check that rejects, or a failing step
 *   that the manifest says proves the submission wrong.
 *   Its exit code must be its own: 126 and up also mean it couldn't start or was killed.
 * - Everything else couldn't finish. A run may end early, but never pass then.
 */
export function decide(manifest: Manifest, report: Report): Decision {
  const couldnt = (reason: string, message: string): Verdict => ({ verdict: 'couldnt_finish', reason, message });

  const reports = new Map<string, StepReport>();
  for (const r of report.steps) {
    if (reports.has(r.step)) return infrastructure(`the node reported step "${r.step}" twice`);
    if (!manifest.steps.some((s) => s.name === r.step)) return infrastructure(`the node reported an unknown step`);
    reports.set(r.step, r);
  }
  for (const r of reports.values()) {
    if (r.end.kind === 'sandbox_error') return infrastructure(`step "${r.step}": ${r.end.message}`);
  }
  // A report with a hole in it isn't one we can judge; an early end has a reason in it.
  for (const step of manifest.steps) {
    const r = reports.get(step.name);
    const fed = step.inputs.every((ref) => {
      const from = reports.get(ref.split('.')[0]);
      return ref.startsWith('job.') || (from !== undefined && endedWell(from) && has(from, ref.split('.')[1]));
    });
    if (r && !fed) return infrastructure(`step "${step.name}" ran without its inputs`);
    if (!r && fed) return infrastructure(`step "${step.name}" could have run but wasn't reported`);
    if (r && !withinLimits(step.outputs, r)) return infrastructure(`step "${step.name}" has outputs it may not have`);
  }

  for (const step of manifest.steps) {
    const r = reports.get(step.name);
    if (step.check && r && endedWell(r) && r.verdict?.status === 'reject') {
      return { verdict: 'rejected', reason: r.verdict.reason, message: r.verdict.message };
    }
    if (step.rejectOnFailure && r?.end.kind === 'exited' && r.end.code >= 1 && r.end.code <= 125) {
      return { verdict: 'rejected', reason: step.rejectOnFailure, message: `Step "${step.name}" failed.` };
    }
  }

  for (const step of manifest.steps) {
    const r = reports.get(step.name);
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

function infrastructure(message: string): Decision {
  return { verdict: 'infrastructure', message };
}

function endedWell(r: StepReport): boolean {
  return r.end.kind === 'exited' && r.end.code === 0;
}

function has(r: StepReport, output: string): boolean {
  return r.outputs.some((o) => o.name === output);
}

function withinLimits(allowed: Manifest['steps'][number]['outputs'], r: StepReport): boolean {
  const names = new Set(r.outputs.map((o) => o.name));
  return (
    names.size === r.outputs.length &&
    r.outputs.every((o) => allowed.some((a) => a.name === o.name && o.bytes <= a.maxBytes))
  );
}
