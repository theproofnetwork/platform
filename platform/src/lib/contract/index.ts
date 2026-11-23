import { z } from 'zod';

/**
 * The contract between the verification Worker, the nodes and verifiers: the
 * manifest a verifier publishes, what a node gets with a lease, and what it
 * reports. JSON Schemas of all three are generated into `contract/`
 * (`npm run contract:build`). Nothing here knows what a verifier checks.
 */

const Name = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
/** A step as it runs: its name, and `-<index>` for one item of a fan-out. */
const Instance = z.string().regex(/^[a-z][a-z0-9_]{0,31}(-(0|[1-9][0-9]{0,2}))?$/);
export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
/** An image by digest, never by tag. */
const Image = z
  .string()
  .max(300)
  .regex(/^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/);
/** `job.<input>` or `<earlier step>.<output>`. */
const Ref = z.string().regex(/^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,31}$/);
/** The same, of one item. */
const InstanceRef = z.string().regex(/^[a-z][a-z0-9_]{0,31}(-(0|[1-9][0-9]{0,2}))?\.[a-z][a-z0-9_]{0,31}$/);
const Reason = Name;

const Limits = z.strictObject({
  pids: z.number().int().min(1).max(32_768),
  /** Only when time is part of the verifier's rules. A job itself runs until its account's quota is spent. */
  seconds: z.number().int().min(1).max(86_400).optional(),
});

/** What a group runs on. Each of its steps may use all of it. */
export const Resources = z.strictObject({
  cpus: z.number().int().min(1).max(64),
  memoryMb: z.number().int().min(64).max(1_048_576),
  diskMb: z.number().int().min(1).max(1_048_576),
});
export type Resources = z.infer<typeof Resources>;

/** Steps that run on one node, one after another, and hand files over there. */
const Group = z.strictObject({ min: Resources, default: Resources });

const Output = z.strictObject({
  name: Name,
  maxBytes: z.number().int().min(1).max(5_000_000_000),
  /** JSON, reported with its value: what a fan-out reads. */
  json: z.boolean().default(false),
});

const Step = z.strictObject({
  name: Name,
  group: Name,
  image: Image,
  command: z.array(z.string().min(1).max(1000)).min(1).max(50),
  inputs: z.array(Ref).max(32).default([]),
  outputs: z.array(Output).max(16).default([]),
  limits: Limits,
  /** A check judges: it writes `verdict.json` and takes part in the verdict. */
  check: z.boolean().default(false),
  /** Runs submitted code, so it can reject but its acceptance counts for nothing. */
  untrusted: z.boolean().default(false),
  /**
   * The reason to reject with when the step itself exits with an error, for a
   * step whose failure proves the submission wrong, such as its build. Without
   * it, a failing step never counts against a submission.
   */
  rejectOnFailure: Reason.optional(),
  /**
   * Runs the step once for each item of a list an earlier step made, at most
   * `max` times. A step that reads `<this>.<output>` gets it from every item.
   */
  forEach: z.strictObject({ list: Ref, max: z.number().int().min(1).max(256) }).optional(),
});
export type Step = z.infer<typeof Step>;

/**
 * What a fan-out runs over. It may come from a submission, so it is only
 * data: it picks no image, command or resources. `needs` are earlier items
 * whose outputs the item gets.
 */
export const Items = z.array(
  z.strictObject({ needs: z.array(z.number().int().min(0)).max(256).default([]), value: z.json().default(null) }),
);
export const MAX_JSON_BYTES = 256_000;

const Entrypoint = z.strictObject({
  inputs: z.array(Name).min(1).max(16),
  steps: z.array(Step).min(1).max(32),
});
export type Entrypoint = z.infer<typeof Entrypoint>;

/** The entry point that judges a submission. Every manifest has it. */
export const VERIFY = 'verify';

/** Cross-references are checked here and aren't part of the JSON Schema. */
export const Manifest = z
  .strictObject({
    version: z.literal(1),
    name: Name,
    groups: z.record(Name, Group),
    entrypoints: z.record(Name, Entrypoint),
  })
  .superRefine((m, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (Object.keys(m.groups).length > 16 || Object.keys(m.entrypoints).length > 16)
      fail('too many groups or entry points');
    for (const [name, g] of Object.entries(m.groups)) {
      if (!atLeast(g.default, g.min)) fail(`the default of group "${name}" is below its minimum`);
    }
    for (const [name, entry] of Object.entries(m.entrypoints)) checkEntrypoint(name, entry, m.groups, fail);
    const verify = m.entrypoints[VERIFY];
    if (!verify) fail('a manifest needs the entry point "verify"');
    else if (!verify.steps.some((s) => s.check && !s.untrusted))
      fail('"verify" needs a check that runs no submitted code');
  });
export type Manifest = z.infer<typeof Manifest>;

export function atLeast(r: Resources, min: Resources): boolean {
  return r.cpus >= min.cpus && r.memoryMb >= min.memoryMb && r.diskMb >= min.diskMb;
}

function checkEntrypoint(
  name: string,
  entry: Entrypoint,
  groups: Record<string, unknown>,
  report: (m: string) => void,
) {
  const fail = (message: string) => report(`entry point "${name}": ${message}`);
  const known = new Set(entry.inputs.map((i) => `job.${i}`));
  if (known.size !== entry.inputs.length) fail('two inputs have the same name');
  const names = new Set<string>(['job']);
  for (const step of entry.steps) {
    if (names.has(step.name)) fail(`the step name "${step.name}" is taken`);
    names.add(step.name);
    if (!Object.hasOwn(groups, step.group)) fail(`step "${step.name}" is in an unknown group`);
    for (const ref of step.inputs) {
      if (!known.has(ref)) fail(`step "${step.name}" reads "${ref}", which no earlier step makes`);
    }
    if (new Set(step.inputs).size !== step.inputs.length) fail(`step "${step.name}" reads an input twice`);
    if (step.forEach) {
      const [from, output] = step.forEach.list.split('.');
      const maker = entry.steps.find((s) => s.name === from);
      if (!known.has(step.forEach.list) || !maker?.outputs.some((o) => o.name === output && o.json)) {
        fail(`step "${step.name}" goes over "${step.forEach.list}", which no earlier step makes as JSON`);
      }
      if (maker?.forEach) fail(`step "${step.name}" goes over a list of a step that is itself a fan-out`);
      if (maker?.group === step.group) fail(`step "${step.name}" goes over a list of its own group`);
    }
    for (const o of step.outputs) {
      if (o.json && o.maxBytes > MAX_JSON_BYTES) fail(`a JSON output is at most ${MAX_JSON_BYTES} bytes`);
    }
    const outputs = new Set(step.outputs.map((o) => o.name));
    if (outputs.size !== step.outputs.length) fail(`step "${step.name}" has two outputs of the same name`);
    if (step.check && step.rejectOnFailure) fail(`the check "${step.name}" rejects through its verdict only`);
    for (const o of outputs) known.add(`${step.name}.${o}`);
  }
  // Each item is leased on its own, so a fan-out has its group to itself.
  for (const step of entry.steps.filter((s) => s.forEach)) {
    if (entry.steps.some((s) => s !== step && s.group === step.group))
      fail(`the fan-out "${step.name}" shares its group`);
  }
  // A group runs in one go, so groups can't wait for each other in a circle.
  const waiting = new Set(entry.steps.map((s) => s.group));
  for (let before = -1; before !== waiting.size;) {
    before = waiting.size;
    for (const g of waiting) if (![...upstream(entry, g)].some((u) => waiting.has(u))) waiting.delete(g);
  }
  if (waiting.size > 0) fail('groups wait for each other in a circle');
}

/** The groups whose outputs a group reads. */
export function upstream(
  entry: { steps: Pick<Step, 'name' | 'group' | 'inputs' | 'forEach'>[] },
  group: string,
): Set<string> {
  const groupOf = new Map(entry.steps.map((s) => [s.name, s.group]));
  const all = entry.steps
    .filter((s) => s.group === group)
    .flatMap((s) => [...s.inputs, ...(s.forEach ? [s.forEach.list] : [])])
    .flatMap((ref) => groupOf.get(ref.split('.')[0]) ?? []);
  return new Set(all.filter((g) => g !== group));
}

/** A step as a node gets it. */
const LeasedStep = Step.omit({ forEach: true, name: true, inputs: true }).extend({
  name: Instance,
  inputs: z.array(InstanceRef).max(1024),
  /** The item of a fan-out, for `/in/item.json`. */
  item: z.strictObject({ index: z.number().int().min(0), value: z.json() }).optional(),
});

/** What a node gets: the steps of one group. The token is for this lease only. */
export const Lease = z.strictObject({
  jobId: z.uuid(),
  leaseNo: z.number().int().min(1),
  token: z.string().min(32).max(200),
  /** Relative, so that a node's clock doesn't matter. Counted from when the node asked. */
  paidForMs: z.number().int().min(0),
  resources: Resources,
  steps: z.array(LeasedStep).min(1).max(32),
  /** What the steps read as `/in/job.json`. */
  params: z.record(z.string(), z.unknown()),
  /** What comes from outside the group. A step whose input isn't here or made here is left out. */
  inputs: z.record(InstanceRef, z.strictObject({ url: z.url({ protocol: /^https$/ }), sha256: Sha256 })),
  /** Outputs other groups need: uploaded before the report. */
  keep: z.array(InstanceRef).max(512),
});
export type Lease = z.infer<typeof Lease>;

/** What a check says. `decline`: it can't judge this. `fault`: it broke. */
export const CheckVerdict = z.strictObject({
  status: z.enum(['accept', 'reject', 'decline', 'fault']),
  reason: Reason,
  message: z.string().max(20_000).default(''),
});

const StepReport = z.strictObject({
  step: Instance,
  /** How it ended. `sandbox_error` is the node's own failure. */
  end: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('exited'), code: z.number().int().min(0).max(255) }),
    z.strictObject({ kind: z.literal('limit'), limit: z.enum(['memory', 'disk', 'pids', 'output', 'time']) }),
    z.strictObject({ kind: z.literal('sandbox_error'), message: z.string().max(2000) }),
  ]),
  outputs: z
    .array(z.strictObject({ name: Name, sha256: Sha256, bytes: z.number().int().min(0), value: z.json().optional() }))
    .max(16),
  /** A check's `verdict.json`, when it wrote a valid one. */
  verdict: CheckVerdict.optional(),
  log: z.strictObject({ sha256: Sha256, bytes: z.number().int().min(0) }).optional(),
});
export type StepReport = z.infer<typeof StepReport>;

export const Report = z.strictObject({ steps: z.array(StepReport).max(32) });
export type Report = z.infer<typeof Report>;

/** What a fetch node gets. */
export const FetchLease = z.strictObject({
  fetchId: z.uuid(),
  leaseNo: z.number().int().min(1),
  token: z.string().min(32).max(200),
  leasedForMs: z.number().int().min(0),
  repoUrl: z
    .string()
    .max(500)
    .regex(/^https:\/\/[a-z0-9.-]+(:443)?\/[A-Za-z0-9._~%/-]+$/),
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  keepFile: z.string().max(500).optional(),
});
export type FetchLease = z.infer<typeof FetchLease>;

/** What a fetch node reports. A bundle must be uploaded before. */
export const FetchReport = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('fetched'),
    /** The commit's tree digest (`verifiers/lean/scripts/tree-digest.sh`). */
    sha256: Sha256,
    bundleSha256: Sha256,
    bytes: z.number().int().min(1).max(100_000_000),
    keptFile: z.string().max(600_000).nullable(),
  }),
  z.strictObject({
    kind: z.literal('refused'),
    error: z.enum(['repository_unreachable', 'commit_not_found', 'submodules_not_supported', 'repository_too_large']),
  }),
]);
export type FetchReport = z.infer<typeof FetchReport>;

/** What a node may upload: one file, of exactly these bytes. */
export const Upload = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('log'),
    step: Instance,
    sha256: Sha256,
    bytes: z.number().int().min(0).max(5_000_000),
  }),
  z.strictObject({ kind: z.literal('output'), ref: InstanceRef, sha256: Sha256, bytes: z.number().int().min(0) }),
]);
