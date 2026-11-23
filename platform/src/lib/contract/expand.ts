import { Items, type Entrypoint, type Step, type StepReport } from './index';

/** A step of a run: as in the manifest, or one item of a fan-out. */
export interface PlannedStep extends Step {
  item?: { index: number; value: unknown };
}

/** The steps of a run as far as they are known. Fan-outs whose list isn't there yet are still whole. */
export interface Plan {
  steps: PlannedStep[];
  /** A fan-out's list can't be used: the run ends with this once nothing is left to do. */
  error?: { reason: string; message: string };
}

/** A run has at most this many steps. */
const MAX_STEPS = 512;

/**
 * The plan of a run, from its entry point and what was reported so far: each
 * fan-out becomes one step per item, in a group of its own. Pure, so it is
 * the same every time and nothing about it needs storing.
 */
export function plan(entry: Entrypoint, reports: StepReport[]): Plan {
  const by = new Map(reports.map((r) => [r.step, r]));
  let error: Plan['error'];
  /** Fan-out to the names its items run under. */
  const items = new Map<string, string[]>();
  const steps: PlannedStep[] = [];
  for (const step of entry.steps) {
    // What reads a fan-out reads it from every item.
    const inputs = step.inputs.flatMap((ref) => {
      const [from, output] = ref.split('.');
      return items.get(from)?.map((name) => `${name}.${output}`) ?? ref;
    });
    if (!step.forEach) {
      steps.push({ ...step, inputs });
      continue;
    }
    const [from, output] = step.forEach.list.split('.');
    const made = by.get(from)?.outputs.find((o) => o.name === output);
    if (!made) {
      steps.push({ ...step, inputs });
      continue;
    }
    const list = Items.safeParse(made.value);
    const bad = !list.success
      ? { reason: 'invalid_list', message: `Step "${from}" made a list that isn't one.` }
      : list.data.length > step.forEach.max || steps.length + list.data.length > MAX_STEPS
        ? { reason: 'too_many_items', message: `Step "${step.name}" may run at most ${step.forEach.max} times.` }
        : list.data.some((item, i) => item.needs.some((n) => n >= i) || new Set(item.needs).size !== item.needs.length)
          ? { reason: 'invalid_list', message: `An item of "${step.name}" needs one that doesn't come before it.` }
          : null;
    if (bad || !list.success) {
      error ??= bad ?? undefined;
      steps.push({ ...step, inputs });
      continue;
    }
    items.set(
      step.name,
      list.data.map((_, i) => `${step.name}-${i}`),
    );
    for (const [i, item] of list.data.entries()) {
      const needed = item.needs.flatMap((n) => step.outputs.map((o) => `${step.name}-${n}.${o.name}`));
      steps.push({
        ...step,
        forEach: undefined,
        name: `${step.name}-${i}`,
        group: `${step.group}-${i}`,
        inputs: [...inputs, ...needed],
        item: { index: i, value: item.value },
      });
    }
  }
  return { steps, error };
}

/** The group of the manifest a planned group comes from. */
export function baseGroup(group: string): string {
  return group.split('-')[0];
}
