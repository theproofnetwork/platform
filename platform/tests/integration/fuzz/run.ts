import type { Ev } from './events';
import type { Model } from './model';
import type { World } from './world';

/**
 * Running a step, and checking it. A step is one operation or several started together. Every step does the same:
 * fingerprint the tables, run the operations (together, on real transactions), find the serial order that explains what
 * came back, hold the database against the model after it, check the rules that need no model, and, when nothing was
 * accepted, check the tables are as they were.
 */

export class Violation extends Error {
  constructor(
    readonly problems: string[],
    context: string,
    log: string[],
  ) {
    super(
      [
        `The money fuzz found ${problems.length === 1 ? 'a problem' : `${problems.length} problems`} (${context}):`,
        ...problems.slice(0, 12).map((p) => `  - ${p}`),
        problems.length > 12 ? `  ... and ${problems.length - 12} more` : '',
        'The steps of this run, last 40:',
        ...log.slice(-40).map((line) => `  ${line}`),
      ]
        .filter(Boolean)
        .join('\n'),
    );
    this.name = 'Violation';
  }
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

/** Copies `from` into `into`, so that the model a run holds stays the same object. */
export function adopt(into: Model, from: Model): void {
  into.balance = from.balance;
  into.banned = from.banned;
  into.feeBps = from.feeBps;
  into.nextShareBps = from.nextShareBps;
  into.markets = from.markets;
  into.keys = from.keys;
  into.stale = from.stale;
}

/** Runs `work` and adds its time to the run's account of where the seconds went (printed with what the run covered). */
async function timed<T>(w: World, phase: string, work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    w.timings.set(phase, (w.timings.get(phase) ?? 0) + performance.now() - started);
  }
}

export async function step(w: World, events: Ev[]): Promise<void> {
  const before = await timed(w, 'fingerprint', () => w.fingerprint());
  // Together, on the pool's own connections: the market's lock has to make them one after the other.
  const settled = await timed(w, 'operations', () => Promise.allSettled(events.map((e) => e.run(w))));
  w.log.push(events.map((e) => e.describe()).join('  ||  '));
  const rejected = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (rejected) {
    // Not a refusal of the platform: a deadlock, a constraint, a crash. It is a finding as it is.
    const reason = rejected.reason as Error;
    throw new Violation(
      [`an operation failed with an error that is not a refusal: ${reason?.message ?? reason}`],
      'an unexpected error',
      w.log,
    );
  }
  for (const e of events) for (const tag of e.tags()) w.count(tag);
  if (events.length > 1) w.count('concurrent pair');

  // The serial order that explains the results: with two operations started together, the pair is right when it equals
  // one of the two serial runs, and wrong when neither fits (two orders priced from one state, a payout missed).
  const failures: string[] = [];
  let adopted: Model | null = null;
  for (const order of permutations(events)) {
    const copy = w.model.clone();
    const problems = order.flatMap((e) => e.apply(copy));
    if (problems.length === 0) {
      adopted = copy;
      break;
    }
    failures.push(
      `${events.length > 1 ? `in the order ${order.map((e) => e.describe()).join(' then ')}: ` : ''}${problems.join('; ')}`,
    );
  }
  if (!adopted)
    throw new Violation(
      failures,
      events.length > 1 ? 'no serial order explains the pair' : 'the result is not what the model says',
      w.log,
    );
  adopt(w.model, adopted);
  // An operation whose result the model cannot predict (a market with resting orders): the rules still hold it.
  if (w.model.stale) await timed(w, 'snapshot', () => w.resync(w.model));

  const snapshot = await timed(w, 'snapshot', () => w.snapshot());
  const problems = [...w.differences(snapshot), ...(await timed(w, 'invariants', () => w.invariants(snapshot)))];
  if (!events.some((e) => e.changed())) {
    // A refused operation leaves the database as it was (the rollback of its transaction).
    const after = await timed(w, 'fingerprint', () => w.fingerprint());
    if (after !== before) problems.push(`a refused operation changed the database: ${before} became ${after}`);
  }
  if (problems.length > 0)
    throw new Violation(problems, 'the database differs from the model, or breaks a rule', w.log);
}
