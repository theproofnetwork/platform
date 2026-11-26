import { fetchGroup, Items, type Entrypoint, type Fetch, type Step, type StepReport } from './index';

/** A step of a run: as in the manifest, one item of a fan-out, or one repository of a fetch. */
export interface PlannedStep extends Step {
  /** Below `/in`, for each input. */
  names: string[];
  item?: { index: number; value: unknown; key: unknown; wants: string[] };
  /** Done by the platform itself. */
  fetch?: Fetch;
}

/** The steps of a run as far as they are known. Fan-outs whose list isn't there yet are still whole. */
export interface Plan {
  steps: PlannedStep[];
  fetches: Fetch[];
  evidence: string[];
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
  /** How many repositories a fetch has got. */
  const fetched = new Map<string, number>();
  const steps: PlannedStep[] = [];
  const entered = new Set<string>();

  const enterFetches = () => {
    for (const fetch of entry.fetches) {
      if (entered.has(fetch.name) || !steps.some((s) => s.name === fetch.list.split('.')[0])) continue;
      entered.add(fetch.name);
      steps.push(fetchStep(fetch, fetch.name, [fetch.list], 'lock'));
      const lock = by.get(fetch.name)?.outputs[0]?.value;
      if (!Array.isArray(lock)) continue;
      fetched.set(fetch.name, lock.length);
      for (const i of lock.keys()) steps.push(fetchStep(fetch, `${fetch.name}-${i}`, [], 'bundle'));
    }
  };

  for (const step of entry.steps) {
    // What reads a fan-out reads it from every item.
    const inputs = step.inputs.flatMap((ref) => {
      const [from, output] = ref.split('.');
      const count = output === 'bundle' ? fetched.get(from) : undefined;
      if (count !== undefined) return Array.from({ length: count }, (_, i) => `${from}-${i}.bundle`);
      return items.get(from)?.map((name) => `${name}.${output}`) ?? ref;
    });
    const whole: PlannedStep = { ...step, inputs, names: inputs };
    if (!step.forEach) {
      steps.push(whole);
      enterFetches();
      continue;
    }
    const { list: listRef, max, sources } = step.forEach;
    const [from, output] = listRef.split('.');
    const made = by.get(from)?.outputs.find((o) => o.name === output);
    const available = sources ? fetched.get(sources) : 0;
    if (!made || available === undefined) {
      steps.push(whole);
      continue;
    }
    const list = Items.safeParse(made.value);
    const bad = !list.success
      ? { reason: 'invalid_list', message: `Step "${from}" made a list that isn't one.` }
      : list.data.length > max || steps.length + list.data.length > MAX_STEPS
        ? { reason: 'too_many_items', message: `Step "${step.name}" may run at most ${max} times.` }
        : list.data.some((item, i) => item.needs.some((n) => n >= i) || new Set(item.needs).size !== item.needs.length)
          ? { reason: 'invalid_list', message: `An item of "${step.name}" needs one that doesn't come before it.` }
          : list.data.some((item) => item.source !== undefined && item.source >= available)
            ? { reason: 'invalid_list', message: `An item of "${step.name}" names a repository that wasn't fetched.` }
            : null;
    if (bad || !list.success) {
      error ??= bad ?? undefined;
      steps.push(whole);
      continue;
    }
    items.set(
      step.name,
      list.data.map((_, i) => `${step.name}-${i}`),
    );
    for (const [i, item] of list.data.entries()) {
      // By position: an item's archive must not depend on where the list has it.
      const extra = [
        ...item.needs.flatMap((n, at) =>
          step.outputs.map((o) => [`${step.name}-${n}.${o.name}`, `need-${at}.${o.name}`] as const),
        ),
        ...(item.source === undefined ? [] : [[`${sources}-${item.source}.bundle`, 'source.bundle'] as const]),
      ];
      steps.push({
        ...step,
        forEach: undefined,
        name: `${step.name}-${i}`,
        group: `${step.group}-${i}`,
        inputs: [...inputs, ...extra.map(([ref]) => ref)],
        names: [...inputs, ...extra.map(([, name]) => name)],
        item: { index: i, value: item.value, key: item.key, wants: item.wants },
      });
    }
  }
  return { steps, fetches: entry.fetches, evidence: entry.evidence, error };
}

function fetchStep(fetch: Fetch, name: string, inputs: string[], output: 'lock' | 'bundle'): PlannedStep {
  return {
    name,
    group: fetchGroup(fetch.name),
    image: '',
    command: [],
    inputs,
    names: inputs,
    outputs: [{ name: output, maxBytes: 1e9, json: output === 'lock', tree: false, grows: false }],
    limits: { pids: 1 },
    check: false,
    untrusted: false,
    fetch,
  };
}

/** The group of the manifest a planned group comes from. */
export function baseGroup(group: string): string {
  return group.split('-')[0];
}
