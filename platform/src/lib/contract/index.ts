import { z } from 'zod';

/**
 * The contract between the verification Worker, the nodes and verifiers: the
 * manifest a verifier publishes, what a node gets with a lease, and what it
 * reports. JSON Schemas of all three are generated into `contract/`
 * (`npm run contract:build`). Nothing here knows what a verifier checks.
 */

const Name = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
export const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
/** An image by digest, never by tag. */
const Image = z
  .string()
  .max(300)
  .regex(/^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/);
/** `job.<input>` or `<earlier step>.<output>`. */
const Ref = z.string().regex(/^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,31}$/);
const Reason = Name;

const Limits = z.strictObject({
  cpus: z.number().int().min(1).max(64),
  memoryMb: z.number().int().min(64).max(1_048_576),
  diskMb: z.number().int().min(1).max(1_048_576),
  pids: z.number().int().min(1).max(32_768),
  /** Only when time is part of the verifier's rules. A job itself runs until its account's quota is spent. */
  seconds: z.number().int().min(1).max(86_400).optional(),
});

const Output = z.strictObject({
  name: Name,
  maxBytes: z.number().int().min(1).max(10_737_418_240),
});

const Step = z.strictObject({
  name: Name,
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
});

/** Cross-references are checked here and aren't part of the JSON Schema. */
export const Manifest = z
  .strictObject({
    version: z.literal(1),
    name: Name,
    inputs: z.array(Name).min(1).max(16),
    steps: z.array(Step).min(1).max(32),
  })
  .superRefine((m, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    const known = new Set(m.inputs.map((i) => `job.${i}`));
    if (known.size !== m.inputs.length) fail('two inputs have the same name');
    const names = new Set<string>(['job']);
    for (const step of m.steps) {
      if (names.has(step.name)) fail(`the step name "${step.name}" is taken`);
      names.add(step.name);
      for (const ref of step.inputs) {
        if (!known.has(ref)) fail(`step "${step.name}" reads "${ref}", which no earlier step makes`);
      }
      if (new Set(step.inputs).size !== step.inputs.length) fail(`step "${step.name}" reads an input twice`);
      const outputs = new Set(step.outputs.map((o) => o.name));
      if (outputs.size !== step.outputs.length) fail(`step "${step.name}" has two outputs of the same name`);
      if (step.check && step.rejectOnFailure) fail(`the check "${step.name}" rejects through its verdict only`);
      for (const o of outputs) known.add(`${step.name}.${o}`);
    }
    if (!m.steps.some((s) => s.check && !s.untrusted)) fail('a manifest needs a check that runs no submitted code');
  });
export type Manifest = z.infer<typeof Manifest>;

/** What a node gets. The token is for this lease only. */
export const Lease = z.strictObject({
  jobId: z.uuid(),
  leaseNo: z.number().int().min(1),
  token: z.string().min(32).max(200),
  /** Relative, so that a node's clock doesn't matter. Counted from when the node asked. */
  paidForMs: z.number().int().min(0),
  manifest: Manifest,
  /** What the verifier reads as `/in/job.json`. */
  params: z.record(z.string(), z.unknown()),
  inputs: z.record(Name, z.strictObject({ url: z.url({ protocol: /^https$/ }), sha256: Sha256 })),
});
export type Lease = z.infer<typeof Lease>;

/** What a check says. `decline`: it can't judge this. `fault`: it broke. */
export const CheckVerdict = z.strictObject({
  status: z.enum(['accept', 'reject', 'decline', 'fault']),
  reason: Reason,
  message: z.string().max(20_000).default(''),
});

const StepReport = z.strictObject({
  step: Name,
  /** How it ended. `sandbox_error` is the node's own failure. */
  end: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('exited'), code: z.number().int().min(0).max(255) }),
    z.strictObject({ kind: z.literal('limit'), limit: z.enum(['memory', 'disk', 'pids', 'output', 'time']) }),
    z.strictObject({ kind: z.literal('sandbox_error'), message: z.string().max(2000) }),
  ]),
  outputs: z.array(z.strictObject({ name: Name, sha256: Sha256, bytes: z.number().int().min(0) })).max(16),
  /** A check's `verdict.json`, when it wrote a valid one. */
  verdict: CheckVerdict.optional(),
  log: z.strictObject({ sha256: Sha256, bytes: z.number().int().min(0) }).optional(),
});
export type StepReport = z.infer<typeof StepReport>;

export const Report = z.strictObject({ steps: z.array(StepReport).max(32) });
export type Report = z.infer<typeof Report>;

/** Where a node may put a step's log: one upload, of exactly these bytes. */
export const LogUpload = z.strictObject({ step: Name, sha256: Sha256, bytes: z.number().int().min(0).max(5_000_000) });
