import { Badge, Fine, Panel, SectionHeading, cn } from '@/components/ui';
import { STEP_STATUS_LABEL, type RunProgress, type StepProgress } from '@/lib/run-progress';

const CARD_WIDTH = 174;
const CARD_HEIGHT = 108;
const COLUMN_GAP = 38;
const ROW_GAP = 32;

function layout(steps: StepProgress[]) {
  const byName = new Map(steps.map((step) => [step.name, step]));
  const columns = new Map<string, number>();
  function column(step: StepProgress): number {
    const cached = columns.get(step.name);
    if (cached !== undefined) return cached;
    const parents = (step.dependsOn ?? []).flatMap((name) => byName.get(name) ?? []);
    const depth = Math.max(0, ...parents.map((parent) => column(parent) + 1));
    columns.set(step.name, depth);
    return depth;
  }

  const rows = new Map<number, number>();
  const nodes = steps.map((step) => {
    const col = column(step);
    const row = rows.get(col) ?? 0;
    rows.set(col, row + 1);
    return { step, col, x: col * (CARD_WIDTH + COLUMN_GAP), y: row * (CARD_HEIGHT + ROW_GAP) };
  });
  return { nodes, byName: new Map(nodes.map((node) => [node.step.name, node])) };
}

function duration(ms: number) {
  if (ms < 1000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${(ms / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function RunSteps({ progress, now }: { progress: RunProgress; now: number }) {
  const { nodes, byName } = layout(progress.steps);
  if (nodes.length === 0) return null;
  const width = Math.max(...nodes.map((node) => node.x)) + CARD_WIDTH;
  const height = Math.max(...nodes.map((node) => node.y)) + CARD_HEIGHT + ROW_GAP / 2;

  return (
    <section aria-labelledby="run-steps-heading" className="mt-6">
      <SectionHeading as="h2" id="run-steps-heading" className="mb-2">
        Verification steps
      </SectionHeading>
      <div
        role="region"
        aria-label="Step dependency graph"
        tabIndex={0}
        className="overflow-x-auto border border-frame bg-highlight p-3 focus-visible:outline-2 focus-visible:outline-accent"
      >
        <div className="relative" style={{ width, height }}>
          <svg aria-hidden="true" width={width} height={height} className="pointer-events-none absolute text-muted">
            {nodes.flatMap((node) =>
              (node.step.dependsOn ?? []).map((name) => {
                const parent = byName.get(name);
                if (!parent) return null;
                const fromX = parent.x + CARD_WIDTH;
                const fromY = parent.y + CARD_HEIGHT / 2;
                const toY = node.y + CARD_HEIGHT / 2;
                const bend = fromX + COLUMN_GAP / 2;
                const lane = parent.y + CARD_HEIGHT + ROW_GAP / 2;
                const end = node.x - COLUMN_GAP / 2;
                const route =
                  node.col === parent.col + 1 ? `H ${bend} V ${toY}` : `H ${bend} V ${lane} H ${end} V ${toY}`;
                return (
                  <path
                    key={`${name}:${node.step.name}`}
                    d={`M ${fromX} ${fromY} ${route} H ${node.x} m -5 -4 l 5 4 -5 4`}
                    stroke="currentColor"
                    fill="none"
                  />
                );
              }),
            )}
          </svg>
          <ul className="m-0 list-none p-0" role="list">
            {nodes.map(({ step, x, y }) => (
              <li
                key={step.name}
                className="absolute"
                style={{ left: x, top: y, width: CARD_WIDTH, height: CARD_HEIGHT }}
              >
                <Panel
                  className={cn(
                    'h-full p-2.5',
                    step.status === 'running' && 'border-accent',
                    step.status === 'done' && 'border-up/50',
                  )}
                  data-status={step.status}
                >
                  <div className="truncate font-mono text-[13px]" title={step.name}>
                    {step.name}
                  </div>
                  <Badge
                    tone={step.status === 'failed' || step.status === 'stalled' ? 'down' : 'muted'}
                    className={cn('inline-block', step.status === 'done' && 'border-up/50 text-up')}
                  >
                    {STEP_STATUS_LABEL[step.status]}
                  </Badge>
                  <Fine className="text-subtle tabular-nums">
                    {step.total !== 1 && (
                      <span className="block">
                        {step.done} of {step.total ?? '?'}
                      </span>
                    )}
                    {step.runningSince && (
                      <span className="block">
                        {duration(Math.max(0, now - Date.parse(step.runningSince)))} since lease
                      </span>
                    )}
                    {step.durationMs !== undefined && (
                      <span className="block">
                        {duration(step.durationMs)}
                        {step.total !== 1 && ' total'}
                      </span>
                    )}
                  </Fine>
                  {!!step.dependsOn?.length && <span className="sr-only">After {step.dependsOn.join(', ')}</span>}
                </Panel>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
