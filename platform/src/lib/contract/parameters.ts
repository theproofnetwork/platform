import { z } from 'zod';

/**
 * The fields a verifier declares for its challenges and submissions, beside
 * their repositories. Few and flat: a form can be made from them, values stay
 * small, and checking a value runs nothing of the verifier's.
 */

const FieldName = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const base = {
  label: z.string().trim().min(1).max(60),
  description: z.string().max(500).optional(),
  optional: z.boolean().default(false),
};
const Choice = z.string().min(1).max(100);

/** Names the platform knows how to show: a Lean module's file, a declaration in it. No patterns of the verifier's own. */
export const FORMATS = {
  text: /^[^\p{Cc}]*$/u,
  lean_module: /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/,
  lean_name: /^[A-Za-z_][A-Za-z0-9_'!?]*(?:\.[A-Za-z_][A-Za-z0-9_'!?]*)*$/,
} as const;

const Field = z.discriminatedUnion('type', [
  z.strictObject({
    ...base,
    type: z.literal('string'),
    format: z.enum(['text', 'lean_module', 'lean_name']).default('text'),
    maxLength: z.number().int().min(1).max(2000).default(200),
  }),
  z.strictObject({
    ...base,
    type: z.literal('integer'),
    min: z.number().int().optional(),
    max: z.number().int().optional(),
  }),
  z.strictObject({ ...base, type: z.literal('boolean') }),
  z.strictObject({ ...base, type: z.literal('choice'), options: z.array(Choice).min(1).max(50) }),
  /** Some of the options, in the options' order. */
  z.strictObject({ ...base, type: z.literal('choices'), options: z.array(Choice).min(1).max(50) }),
]);
export type Field = z.infer<typeof Field>;

const Fields = z.record(FieldName, Field).refine((f) => Object.keys(f).length <= 20, 'at most 20 fields');
export type Fields = z.infer<typeof Fields>;

/**
 * The most an uploaded file may be: what one request to the store takes, so that the store itself ties the
 * bytes to their sha256 (`x-amz-checksum-sha256`, as for nodes' uploads). Larger ones would need multipart
 * uploads, whose parts the store can't tie to the whole file's hash (#33).
 */
export const MAX_UPLOAD_BYTES = 5_000_000_000;

/**
 * The largest zstd window a `zstd` file may ask for: 1 GiB (`--long=30`), what the published export of the
 * Riemann hypothesis needs (#33). A decompressor needs about that much memory.
 */
export const MAX_ZSTD_WINDOW_BYTES = 2 ** 30;

/**
 * A file a submitter may upload beside the repository (#33), such as a proof's export. The platform stores it,
 * checks its size and, for `zstd`, that it is a zstd stream with a window of at most `MAX_ZSTD_WINDOW_BYTES`,
 * and gives it to the entry point `verify` as the input of the same name. What is in it is the verifier's
 * business, and every step must treat it as hostile bytes.
 *
 * Always optional for now: repositories stay the way to submit. A submission without it runs `verify` without
 * the steps that read it, and without those that read what they made.
 */
const File = z.strictObject({
  label: base.label,
  description: base.description,
  maxBytes: z.number().int().min(1).max(MAX_UPLOAD_BYTES),
  format: z.enum(['bytes', 'zstd']).default('bytes'),
});
export type FileField = z.infer<typeof File>;

const Files = z.record(FieldName, File).refine((f) => Object.keys(f).length <= 4, 'at most 4 files');
export type Files = z.infer<typeof Files>;

export const Parameters = z.strictObject({
  challenge: z
    .strictObject({
      /** Whether a challenge has a repository. */
      source: z.enum(['required', 'none']).default('required'),
      fields: Fields.default({}),
    })
    .default({ source: 'required', fields: {} }),
  submission: z
    .strictObject({ fields: Fields.default({}), files: Files.default({}) })
    .default({ fields: {}, files: {} }),
});
export type Parameters = z.infer<typeof Parameters>;

export type Value = string | number | boolean | string[];
export type Values = Record<string, Value>;

/** What an API takes, before it is checked against a verifier's fields. */
export const AnyValues = z
  .record(
    z.string().max(32),
    z.union([z.string().max(2000), z.number(), z.boolean(), z.array(z.string().max(100)).max(50)]),
  )
  .refine((v) => Object.keys(v).length <= 20, 'at most 20 values');

/** The values as they are stored, or what is wrong with them. Equal values are stored equally. */
export function checkValues(fields: Fields, values: Values): { values: Values } | { problem: string } {
  for (const name of Object.keys(values)) {
    if (!Object.hasOwn(fields, name)) return { problem: `${name}: the verifier has no such field` };
  }
  const checked: Values = {};
  for (const [name, field] of Object.entries(fields)) {
    if (!Object.hasOwn(values, name)) {
      if (field.optional) continue;
      return { problem: `${name}: ${field.label} is missing` };
    }
    const value = checkValue(field, values[name]);
    if (value === null) return { problem: `${name}: not a valid ${field.label}` };
    checked[name] = value;
  }
  return { values: checked };
}

function checkValue(field: Field, value: Value): Value | null {
  switch (field.type) {
    case 'string':
      return typeof value === 'string' &&
        value.length >= 1 &&
        value.length <= field.maxLength &&
        // Half a character can't be stored.
        value.isWellFormed() &&
        FORMATS[field.format].test(value)
        ? value
        : null;
    case 'integer':
      return typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= (field.min ?? value) &&
        value <= (field.max ?? value)
        ? value
        : null;
    case 'boolean':
      return typeof value === 'boolean' ? value : null;
    case 'choice':
      return typeof value === 'string' && field.options.includes(value) ? value : null;
    case 'choices':
      if (!Array.isArray(value) || value.some((v) => !field.options.includes(v))) return null;
      if (new Set(value).size !== value.length) return null;
      return field.options.filter((o) => value.includes(o));
  }
}

/** The value of the first field of a format, to show what it names. */
export function valueOf(fields: Fields, format: keyof typeof FORMATS, values: Values): string | null {
  const found = Object.entries(fields).find(([, f]) => f.type === 'string' && f.format === format);
  const value = found && values[found[0]];
  return typeof value === 'string' ? value : null;
}

/** What a verifier declares. */
export function parametersOf(verifier: { manifest: { parameters: Parameters } }): Parameters {
  return verifier.manifest.parameters;
}
