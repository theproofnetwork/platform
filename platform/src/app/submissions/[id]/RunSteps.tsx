import { cn } from '@/components/ui';
import { STEP_STATUS_LABEL, type RunProgress, type StepStatus } from '@/lib/run-progress';

const TONE: Record<StepStatus, string> = {
  done: 'text-up',
  failed: 'text-down',
  running: 'font-semibold text-ink',
  queued: 'text-ink',
  waiting: 'text-muted',
  stalled: 'text-down',
  skipped: 'text-faint',
};

/**
 * The steps of a submission's run while it waits for a verdict (#301), in the manifest's order: which are done,
 * running, queued or still to come. Its page reloads meanwhile (`RefreshWhile`), so this follows the run.
 */
export function RunSteps({ progress }: { progress: RunProgress }) {
  return (
    <section aria-label="Its run" className="mt-6 font-sans text-sm">
      <h2 className="mb-1 text-xs font-semibold tracking-wide text-muted uppercase">Its run</h2>
      <ol className="space-y-0.5">
        {progress.steps.map((step, i) => (
          <li key={step.name} className="flex justify-between gap-3" data-status={step.status}>
            <span>
              <span className="mr-2 text-faint tabular-nums">{i + 1}.</span>
              <span className="font-mono text-[13px]">{step.name}</span>
            </span>
            <span className={cn('shrink-0', TONE[step.status])}>
              {STEP_STATUS_LABEL[step.status]}
              {step.total !== 1 && (
                <span className="text-muted tabular-nums">
                  {' '}
                  ({step.done} of {step.total ?? '?'})
                </span>
              )}
            </span>
          </li>
        ))}
      </ol>
      <p className="mt-1 text-[12px] text-muted">
        The verifier’s steps, in order. Steps of one group run together on one machine, so they show as running
        together.
      </p>
    </section>
  );
}
