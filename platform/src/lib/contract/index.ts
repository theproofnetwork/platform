import { z } from 'zod';
import { FieldName, Fields, Parameters, RepositoryPath } from './parameters';

/**
 * The contract between the verification Worker, the nodes and verifiers: the
 * manifest a verifier publishes, what a node gets with a lease, and what it
 * reports. JSON Schemas of all three are generated into `contract/`
 * (`npm run contract:build`). Nothing here knows what a verifier checks.
 */

const Name = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
/** A step as it runs: its name, and `-<index>` for one item of a fan-out. */
export const Instance = z.string().regex(/^[a-z][a-z0-9_]{0,31}(-(0|[1-9][0-9]{0,2}))?$/);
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

/** What nodes have the disk for, and an upload the parts. */
export const MAX_OUTPUT_BYTES = 50_000_000_000;

const Output = z.strictObject({
  name: Name,
  maxBytes: z.number().int().min(1).max(MAX_OUTPUT_BYTES),
  /** JSON, reported with its value: what a fan-out reads. */
  json: z.boolean().default(false),
  /** A directory. Only its regular files are kept. */
  tree: z.boolean().default(false),
  /**
   * A directory that is kept between runs and only ever gets more files. Its
   * step finds in it what earlier ones made of the same inputs: which archive
   * that is, the platform derives from everything the step can read
   * (`archive.ts`), so nothing that differs can share one. The step must be
   * the first of its group. When the account's quota is nearly used up, it gets
   * SIGTERM, and what it has is kept if it then exits with `AGAIN` in time.
   */
  grows: z.boolean().default(false),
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
   * `sources`: the fetch whose repositories the items may name.
   */
  forEach: z.strictObject({ list: Ref, max: z.number().int().min(1).max(256), sources: Name.optional() }).optional(),
});
export type Step = z.infer<typeof Step>;

/** A relative path, below an archive. */
const Path = z
  .string()
  .max(400)
  .regex(/^(?!\.{1,2}(\/|$))[A-Za-z0-9_.@+-]+(\/(?!\.{1,2}(\/|$))[A-Za-z0-9_.@+-]+)*$/);

/**
 * What a fan-out runs over. It may come from a submission, so it is only
 * data: it picks no image, command or resources.
 */
export const Items = z.array(
  z.strictObject({
    /** Earlier items whose outputs the item gets, as `/in/need-<position here>.<output>`. */
    needs: z.array(z.number().int().min(0)).max(256).default([]),
    /** A repository the fetch got, as `/in/source.bundle`. */
    source: z.number().int().min(0).optional(),
    value: z.json().default(null),
    /** Part of what tells archives apart, for whatever else decides what a step makes. */
    key: z.json().default(null),
    /** Files the step's archive should have. When it has them all, the step doesn't run. */
    wants: z.array(Path).max(20_000).default([]),
  }),
);
export const MAX_JSON_BYTES = 1_000_000;

/** Any public host by name: no address in any notation, and nothing local. Where it really leads, the node checks. */
const PUBLIC_REPO = /^https:\/\/([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(:443)?\/[A-Za-z0-9._~%/-]+$/;

/** What a fetch gets: public repositories, each at a commit. */
export const Sources = z.array(
  z.strictObject({
    name: z.string().min(1).max(200),
    url: z.string().max(500).regex(PUBLIC_REPO),
    commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  }),
);

/**
 * Repositories a step asked for, copied by the platform before the steps that
 * read them. `<fetch>.lock` says what they are, with the digest of each;
 * `<fetch>.bundle` is all of them, as `/in/<fetch>-<index>.bundle`.
 */
const Fetch = z.strictObject({ name: Name, list: Ref, max: z.number().int().min(1).max(128) });
export type Fetch = z.infer<typeof Fetch>;

const Entrypoint = z.strictObject({
  inputs: z.array(Name).max(16),
  steps: z.array(Step).min(1).max(32),
  fetches: z.array(Fetch).max(8).default([]),
  /** Outputs that stay, as evidence of what was judged. */
  evidence: z.array(Ref).max(16).default([]),
  /** Of its evidence, what other entry points may have as an input, by that input's name. */
  results: z.record(Name, Ref).default({}),
});
export type Entrypoint = z.infer<typeof Entrypoint>;

/** The entry point that judges a submission. Every manifest has it. */
export const VERIFY = 'verify';
/**
 * Judges an export its submitter built and uploaded (issue #33), instead of a repository: optional. It gets
 * the file as `job.export`, and what `check_challenge` made, as `verify` does. No submitted code runs.
 */
export const VERIFY_EXPORT = 'verify_export';
/** Looks at a challenge before there is a market on it. What it makes of it, `verify` gets: made once, and fixed. */
export const CHECK_CHALLENGE = 'check_challenge';

export const SubmissionMethodId = Name;
export const SubmissionMethod = z.strictObject({
  source: z.enum(['repository', 'upload']),
  entrypoint: Name,
  fields: Fields.default({}),
});
export type SubmissionMethod = z.infer<typeof SubmissionMethod>;
export const SubmissionMethodPresentation = z.strictObject({
  label: z.string().trim().min(1).max(80),
  instructions: z.string().trim().min(1).max(4000).optional(),
  docsPath: RepositoryPath.optional(),
  upload: z
    .strictObject({
      extensions: z
        .array(z.string().regex(/^\.[a-z0-9][a-z0-9.+-]{0,20}$/))
        .max(12)
        .optional(),
      mediaTypes: z
        .array(z.string().regex(/^[a-z0-9][a-z0-9.+-]{0,62}\/[a-z0-9][a-z0-9.+-]{0,62}$/))
        .max(12)
        .optional(),
    })
    .optional(),
});
export type SubmissionMethodPresentation = z.infer<typeof SubmissionMethodPresentation>;
export const ChallengePresentation = z.strictObject({
  titleFrom: FieldName.optional(),
  titleStyle: z.enum(['text', 'identifier']).optional(),
  moduleFromLink: z
    .strictObject({
      field: FieldName,
      extension: z.string().regex(/^\.[a-z0-9][a-z0-9.+-]{0,20}$/),
    })
    .optional(),
  rules: z
    .strictObject({
      text: z.string().trim().min(1).max(4000),
      docsPath: RepositoryPath.optional(),
    })
    .optional(),
  statement: z
    .strictObject({
      label: z.string().trim().min(1).max(80),
      language: z
        .string()
        .regex(/^[a-z][a-z0-9_+-]{0,31}$/)
        .optional(),
      source: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('snapshotFile'), pathField: FieldName }),
        z.strictObject({ kind: z.literal('checkOutput'), ref: Ref }),
      ]),
    })
    .optional(),
});
export const ChallengePresentationView = ChallengePresentation.extend({ rulesUrl: z.string().optional() });
export type ChallengePresentationView = z.infer<typeof ChallengePresentationView>;

export const StatementLocation = z
  .strictObject({
    path: RepositoryPath,
    startLine: z.number().int().min(1).max(1_000_000).optional(),
    endLine: z.number().int().min(1).max(1_000_000).optional(),
  })
  .refine(
    (location) =>
      location.endLine === undefined || (location.startLine !== undefined && location.endLine >= location.startLine),
    'invalid statement line range',
  );
export type StatementLocation = z.infer<typeof StatementLocation>;

export const MAX_STATEMENT_TEXT = 20_000;
export const StatementPreview = z.strictObject({
  text: z
    .string()
    .min(1)
    .max(MAX_STATEMENT_TEXT)
    .refine((text) => text.isWellFormed() && !text.includes('\0')),
  location: StatementLocation.optional(),
});

export const SubmissionMethodView = SubmissionMethod.extend({
  presentation: SubmissionMethodPresentation,
  docsUrl: z.string().optional(),
  legacy: z.boolean().optional(),
});
export type SubmissionMethodView = z.infer<typeof SubmissionMethodView>;

/** Cross-references are checked here and aren't part of the JSON Schema. */
export const Manifest = z
  .strictObject({
    version: z.literal(1),
    name: Name,
    groups: z.record(Name, Group),
    parameters: Parameters.default(Parameters.parse({})),
    entrypoints: z.record(Name, Entrypoint),
    submissionMethods: z.record(SubmissionMethodId, SubmissionMethod).optional(),
    presentation: z
      .strictObject({
        submissionMethods: z.record(SubmissionMethodId, SubmissionMethodPresentation).optional(),
        challenge: ChallengePresentation.optional(),
      })
      .optional(),
  })
  .superRefine((m, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (Object.keys(m.groups).length > 16 || Object.keys(m.entrypoints).length > 16)
      fail('too many groups or entry points');
    for (const [name, g] of Object.entries(m.groups)) {
      if (!atLeast(g.default, g.min)) fail(`the default of group "${name}" is below its minimum`);
    }
    for (const [name, entry] of Object.entries(m.entrypoints)) checkEntrypoint(name, entry, m.groups, fail);
    const check = m.entrypoints[CHECK_CHALLENGE];
    const source = m.parameters.challenge.source === 'required' ? ['challenge'] : [];
    const display = m.presentation?.challenge;
    const fields = m.parameters.challenge.fields;
    if (
      display?.titleFrom &&
      (!Object.hasOwn(fields, display.titleFrom) || fields[display.titleFrom].type !== 'string')
    ) {
      fail('presentation.challenge.titleFrom must name a challenge string field');
    }
    if (display?.titleStyle && !display.titleFrom) fail('titleStyle needs titleFrom');
    if (display?.moduleFromLink) {
      const field = display.moduleFromLink.field;
      if (source.length === 0 || !Object.hasOwn(fields, field) || fields[field].type !== 'string') {
        fail('moduleFromLink needs a challenge repository and a string field');
      }
    }
    const preview = display?.statement?.source;
    if (preview?.kind === 'snapshotFile') {
      const field = Object.hasOwn(fields, preview.pathField) ? fields[preview.pathField] : undefined;
      if (source.length === 0 || field?.type !== 'string' || field.format !== 'repo_path' || field.optional) {
        fail('snapshotFile needs a required repo_path field and a challenge repository');
      }
    }
    if (preview?.kind === 'checkOutput') {
      const [step, name] = preview.ref.split('.');
      const producer = check?.steps.find((s) => s.name === step);
      const output = producer?.outputs.find((o) => o.name === name);
      if (!check?.evidence.includes(preview.ref) || !output?.json || producer?.forEach || output.maxBytes > 160_000) {
        fail('checkOutput needs a retained JSON output of check_challenge, at most 160 KB');
      }
    }
    const presentations = m.presentation?.submissionMethods ?? {};
    const methods = submissionMethodsOf(m);
    if (m.submissionMethods && (Object.keys(methods).length < 1 || Object.keys(methods).length > 16))
      fail('declare between 1 and 16 submission methods');
    for (const id of Object.keys(presentations)) {
      if (!m.submissionMethods || !Object.hasOwn(m.submissionMethods, id))
        fail(`presentation refers to unknown submission method "${id}"`);
    }

    const checkInputs = check?.inputs.filter((input) => !source.includes(input)) ?? [];
    const results = Object.keys(check?.results ?? {});
    if (m.submissionMethods && source.some((input) => results.includes(input))) {
      fail(`a result of "${CHECK_CHALLENGE}" cannot replace a challenge source`);
    }
    if (checkInputs.length) fail(`nothing gives "${CHECK_CHALLENGE}" the inputs ${checkInputs.join(', ')}`);
    for (const [id, method] of Object.entries(methods)) {
      const entry = Object.hasOwn(m.entrypoints, method.entrypoint) && m.entrypoints[method.entrypoint];
      if (!entry || method.entrypoint === CHECK_CHALLENGE) {
        fail(`submission method "${id}" needs a submission entry point "${method.entrypoint}"`);
        continue;
      }
      const input = method.source === 'upload' ? 'export' : 'submission';
      const given = [...source, input, ...results];
      const unknown = entry.inputs.filter((name) => !given.includes(name));
      if (unknown.length) fail(`nothing gives "${method.entrypoint}" the inputs ${unknown.join(', ')}`);
      if (m.submissionMethods && !entry.inputs.includes(input))
        fail(`submission method "${id}" must read job.${input}`);
      if (!entry.steps.some((step) => step.check && !step.untrusted))
        fail(`"${method.entrypoint}" needs a check that runs no submitted code`);
      if ((m.submissionMethods && results.includes(input)) || (input === 'export' && results.includes('export')))
        fail(`no result of "${CHECK_CHALLENGE}" may be called "${input}"`);
      if (m.submissionMethods && !Object.hasOwn(presentations, id))
        fail(`submission method "${id}" needs presentation`);
      if (presentations[id]?.upload && method.source !== 'upload') fail(`submission method "${id}" is not an upload`);
    }
  });
export type Manifest = z.infer<typeof Manifest>;

/** The methods supported by a pinned manifest, including the original two entry points. */
export function submissionMethodsOf(manifest: Manifest): Record<string, SubmissionMethod> {
  if (manifest.submissionMethods) return manifest.submissionMethods;
  const methods: Record<string, SubmissionMethod> = {
    repository: { source: 'repository', entrypoint: VERIFY, fields: manifest.parameters.submission.fields },
  };
  if (manifest.entrypoints[VERIFY_EXPORT]) {
    methods.export = { source: 'upload', entrypoint: VERIFY_EXPORT, fields: {} };
  }
  return methods;
}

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
  // What items read has names of its own.
  const names = new Set<string>(['job', 'need', 'source']);
  const addFetches = () => {
    for (const f of entry.fetches) {
      if (names.has(f.name) || !known.has(f.list)) continue;
      const [from, output] = f.list.split('.');
      const maker = entry.steps.find((s) => s.name === from);
      if (!maker?.outputs.some((o) => o.name === output && o.json) || maker.forEach) continue;
      names.add(f.name);
      known.add(`${f.name}.lock`).add(`${f.name}.bundle`);
    }
  };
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
      if (step.forEach.sources && !known.has(`${step.forEach.sources}.lock`)) {
        fail(`step "${step.name}" takes sources from "${step.forEach.sources}", which isn't a fetch before it`);
      }
    }
    for (const o of step.outputs) {
      if (o.json && o.maxBytes > MAX_JSON_BYTES) fail(`a JSON output is at most ${MAX_JSON_BYTES} bytes`);
      if (Number(o.json) + Number(o.tree) + Number(o.grows) > 1) fail('an output is of one kind');
      if (o.grows && step.outputs.length > 1) fail(`step "${step.name}" has another output beside its archive`);
      if (o.grows && step.check) fail(`the check "${step.name}" can't have an archive`);
    }
    // A group has one archive at most, and what is leased together starts with it.
    if (step.outputs.some((o) => o.grows) && entry.steps.find((s) => s.group === step.group) !== step) {
      fail(`step "${step.name}" has an archive and isn't the first of its group`);
    }
    const outputs = new Set(step.outputs.map((o) => o.name));
    if (outputs.size !== step.outputs.length) fail(`step "${step.name}" has two outputs of the same name`);
    if (step.check && step.rejectOnFailure) fail(`the check "${step.name}" rejects through its verdict only`);
    for (const o of outputs) known.add(`${step.name}.${o}`);
    addFetches();
  }
  for (const f of entry.fetches) {
    if (!known.has(`${f.name}.lock`)) fail(`the fetch "${f.name}" has no usable list, or a name that is taken`);
  }
  if (new Set(entry.fetches.map((f) => f.name)).size !== entry.fetches.length) fail('two fetches have the same name');
  for (const ref of entry.evidence) {
    const [from, output] = ref.split('.');
    if (!entry.steps.find((s) => s.name === from)?.outputs.some((o) => o.name === output && !o.grows))
      fail(`the evidence "${ref}" is no step's output`);
  }
  for (const [name, ref] of Object.entries(entry.results)) {
    const maker = entry.steps.find((s) => s.name === ref.split('.')[0]);
    const output = maker?.outputs.find((o) => `${maker.name}.${o.name}` === ref);
    if (name === 'challenge' || name === 'submission') fail(`the result "${name}" has the name of an input`);
    if (!entry.evidence.includes(ref)) fail(`the result "${name}" isn't part of the evidence`);
    if (maker?.forEach || output?.tree) fail(`the result "${name}" isn't one file`);
  }
  // Each item is leased on its own, so a fan-out has its group to itself.
  for (const step of entry.steps.filter((s) => s.forEach)) {
    if (entry.steps.some((s) => s !== step && s.group === step.group))
      fail(`the fan-out "${step.name}" shares its group`);
  }
  // A group runs in one go, so groups can't wait for each other in a circle.
  const waiting = new Set([...entry.steps.map((s) => s.group), ...entry.fetches.map((f) => fetchGroup(f.name))]);
  for (let before = -1; before !== waiting.size;) {
    before = waiting.size;
    for (const g of waiting) if (![...upstream(entry, g)].some((u) => waiting.has(u))) waiting.delete(g);
  }
  if (waiting.size > 0) fail('groups wait for each other in a circle');
}

/** A fetch takes its turn like a group, under a name no group can have. */
export function fetchGroup(name: string): string {
  return `@${name}`;
}

/** The groups whose outputs a group reads. */
export function upstream(
  entry: {
    steps: Pick<Step, 'name' | 'group' | 'inputs' | 'forEach'>[];
    fetches?: Pick<Fetch, 'name' | 'list'>[];
  },
  group: string,
): Set<string> {
  const groupOf = new Map(entry.steps.map((s) => [s.name, s.group]));
  for (const f of entry.fetches ?? []) groupOf.set(f.name, fetchGroup(f.name));
  const all = [
    ...entry.steps
      .filter((s) => s.group === group)
      .flatMap((s) => [
        ...s.inputs,
        ...(s.forEach ? [s.forEach.list] : []),
        ...(s.forEach?.sources ? [`${s.forEach.sources}.lock`] : []),
      ]),
    ...(entry.fetches ?? []).filter((f) => fetchGroup(f.name) === group).map((f) => f.list),
  ].flatMap((ref) => groupOf.get(ref.split('.')[0]) ?? []);
  return new Set(all.filter((g) => g !== group));
}

/** A step as a node gets it. */
const LeasedStep = Step.omit({ forEach: true, name: true, group: true, inputs: true }).extend({
  group: Instance,
  name: Instance,
  /** `as`: below `/in`. A tree is a directory there. */
  inputs: z.array(z.strictObject({ from: InstanceRef, as: InstanceRef })).max(1024),
  /** The item of a fan-out, for `/in/item.json`. */
  item: z
    .strictObject({ index: z.number().int().min(0), value: z.json(), key: z.json(), wants: z.array(Path) })
    .optional(),
  /** The archive as it is: null when there is none yet. `complete`: it has all the item wants, so nothing is run. */
  archive: z
    .strictObject({
      url: z.url({ protocol: /^https$/ }),
      sha256: Sha256,
      bytes: z.number().int().min(0),
      complete: z.boolean(),
    })
    .nullable()
    .optional(),
});

/** Where an input comes from: the store, or here. */
const LeasedInput = z.union([
  z.strictObject({ url: z.url({ protocol: /^https$/ }), sha256: Sha256, tree: z.boolean() }),
  z.strictObject({ value: z.json() }),
]);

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
  inputs: z.record(InstanceRef, LeasedInput),
  /** Our copies of the steps' images, by digest. An image without one comes from its registry. */
  images: z.record(Sha256, z.strictObject({ url: z.url({ protocol: /^https$/ }), sha256: Sha256 })).default({}),
  /** Outputs other groups need: uploaded before the report. */
  keep: z.array(InstanceRef).max(512),
});
export type Lease = z.infer<typeof Lease>;

/** At most so many of each, the most recently used first. */
export const MAX_HELD_IMAGES = 64;
export const MAX_HELD_TREES = 256;

/**
 * What a node asks for work with: what it has unpacked, so that it gets a job that needs it. Both
 * are optional; a node that sends neither is served as one that has nothing. It may lie, and then
 * only chooses worse for itself: every input is still checked by its hash.
 */
export const LeaseRequest = z.object({
  /** Images by digest. */
  images: z.array(Sha256).max(MAX_HELD_IMAGES).optional(),
  /** Directories a step reads (`tree` inputs, such as archives), by the hash of what was downloaded. */
  trees: z.array(Sha256).max(MAX_HELD_TREES).optional(),
});

/**
 * What a node has, as far as it can be used: only the first so many entries are looked at, so a long
 * list costs nothing more, and of those what isn't a hash is dropped.
 */
export function heldOf(body: unknown): { images: string[]; trees: string[] } {
  const field = (name: 'images' | 'trees', max: number): string[] => {
    const list = (body as Record<string, unknown> | null)?.[name];
    if (!Array.isArray(list)) return [];
    return [...new Set(list.slice(0, max).filter((h): h is string => Sha256.safeParse(h).success))];
  };
  return { images: field('images', MAX_HELD_IMAGES), trees: field('trees', MAX_HELD_TREES) };
}

/** What a check says. `decline`: it can't judge this. `fault`: it broke. */
export const CheckVerdict = z.strictObject({
  status: z.enum(['accept', 'reject', 'decline', 'fault']),
  reason: Reason,
  message: z.string().max(20_000).default(''),
});

const StepReport = z.strictObject({
  step: Instance,
  /**
   * How it ended. `sandbox_error` is the node's own failure. `quota`: the node
   * had it stop, as its account's quota was nearly used up; its archive is kept.
   */
  end: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('exited'), code: z.number().int().min(0).max(255) }),
    z.strictObject({ kind: z.literal('limit'), limit: z.enum(['memory', 'disk', 'pids', 'output', 'time', 'quota']) }),
    z.strictObject({ kind: z.literal('sandbox_error'), message: z.string().max(2000) }),
  ]),
  outputs: z
    .array(
      z.strictObject({
        name: Name,
        sha256: Sha256,
        bytes: z.number().int().min(0),
        value: z.json().optional(),
        /** Which of the wanted files an archive has now. */
        has: z.array(Path).max(20_000).optional(),
      }),
    )
    .max(16),
  /** A check's `verdict.json`, when it wrote a valid one. */
  verdict: CheckVerdict.optional(),
  log: z.strictObject({ sha256: Sha256, bytes: z.number().int().min(0) }).optional(),
  /** How long it ran, without what comes before and after. */
  ms: z.number().int().min(0).optional(),
  /** What else the node spent time on since the last step, in words. */
  took: z.string().max(500).optional(),
});
export type StepReport = z.infer<typeof StepReport>;

/** Postgres can't store it as JSON otherwise. */
export function storable(value: unknown): boolean {
  if (typeof value === 'string') return !value.includes('\0') && value.isWellFormed();
  if (Array.isArray(value)) return value.every(storable);
  if (value === null || typeof value !== 'object') return true;
  return Object.entries(value).every(([k, v]) => storable(k) && storable(v));
}

export const Report = z
  .strictObject({ steps: z.array(StepReport).max(32) })
  .refine(storable, 'text that can’t be stored');
export type Report = z.infer<typeof Report>;

/**
 * What a step with an archive exits with to have what it made so far kept,
 * and to be run again. Each time, something new must have been made.
 */
export const AGAIN = 75;

/** What a fetch node gets. */
export const FetchLease = z.strictObject({
  fetchId: z.uuid(),
  leaseNo: z.number().int().min(1),
  token: z.string().min(32).max(200),
  leasedForMs: z.number().int().min(0),
  repoUrl: z.string().max(500).regex(PUBLIC_REPO),
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  keepFile: z.string().max(500).optional(),
  /** The repository at this commit is stored already (#126): only what is kept is read from it, and nothing is uploaded. */
  bundle: z
    .strictObject({
      url: z.url({ protocol: /^https$/ }),
      sha256: Sha256,
      bytes: z.number().int().min(1).max(100_000_000),
    })
    .optional(),
});
export type FetchLease = z.infer<typeof FetchLease>;

/** The most a browsable copy may be: 20 MB of files, the index, and their headers. */
export const MAX_SOURCES_BYTES = 30_000_000;

/** What a fetch node reports. A bundle must be uploaded before. */
export const FetchReport = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('fetched'),
    /** The commit's tree digest (`contract/tree-digest.sh`). */
    sha256: Sha256,
    bundleSha256: Sha256,
    bytes: z.number().int().min(1).max(100_000_000),
    keptFile: z.string().max(600_000).nullable(),
    /**
     * How many lines the commit's text files have (#78): each regular file of at most 1 MiB without a NUL in its
     * first 8000 bytes, a line ended by `\n` or by the end of the file (`executor/src/inspect.pl`). Optional: a
     * node from before it sends none, and the platform counts the kept file instead.
     */
    lineCount: z.number().int().min(0).max(2_147_483_647).optional(),
    /**
     * The browsable copy of the commit's text files (#148, `server/snapshots/source-archive.ts`), uploaded before
     * as `of: "sources"`. Optional: a node from before it sends none, and pages then say no browsable copy was kept.
     */
    sources: z.strictObject({ sha256: Sha256, bytes: z.number().int().min(1).max(MAX_SOURCES_BYTES) }).optional(),
    /**
     * The path of the commit's first submodule (a gitlink, #176), as UTF-8 with every invalid byte replaced, cut to
     * 1024 bytes first. Absent when it has none. The bundle holds the commit as it is: a submodule is an empty
     * folder once checked out, as Lake leaves it in a dependency, and the platform refuses one in a challenge or a
     * submission. A node from before it refuses such a commit (`submodules_not_supported`).
     */
    submodule: z.string().min(1).max(4096).optional(),
  }),
  z.strictObject({
    kind: z.literal('refused'),
    /** `submodules_not_supported` only from a node from before #176. */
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
export type Upload = z.infer<typeof Upload>;

/** That all parts of a large upload are there, in order. */
export const Uploaded = z.strictObject({
  file: Upload,
  uploadId: z
    .string()
    .min(1)
    .max(2000)
    .refine((s) => s.isWellFormed()),
  etags: z
    .array(z.string().regex(/^[A-Za-z0-9._-]{1,200}$/))
    .min(1)
    .max(200),
});

/** What a fetch node gets to copy an image. */
export const ImageLease = z.strictObject({
  image: Image,
  leaseNo: z.number().int().min(1),
  token: z.string().min(32).max(200),
  leasedForMs: z.number().int().min(0),
});
export type ImageLease = z.infer<typeof ImageLease>;

/** An image as one file system may be this large, packed. */
export const MAX_IMAGE_BYTES = 10_000_000_000;

export const ImageReport = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('copied'), sha256: Sha256, bytes: z.number().int().min(1).max(MAX_IMAGE_BYTES) }),
  z.strictObject({
    kind: z.literal('refused'),
    error: z.enum(['image_not_found', 'image_too_large', 'image_invalid']),
  }),
]);
export type ImageReport = z.infer<typeof ImageReport>;
