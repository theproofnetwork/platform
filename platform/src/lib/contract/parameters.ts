import { z } from 'zod';

/**
 * The fields a verifier declares for its challenges and submissions, beside
 * their repositories. Few and flat: a form can be made from them, values stay
 * small, and checking a value runs nothing of the verifier's.
 */

export const FieldName = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const REPO_PATH = /^(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._ -]+\/)*(?!\.{1,2}$)[A-Za-z0-9._ -]+$/;
export const RepositoryPath = z.string().max(512).regex(REPO_PATH);
const Example = z.union([z.string().max(2000), z.number(), z.boolean(), z.array(z.string().max(100)).max(50)]);
const base = {
  label: z.string().trim().min(1).max(60),
  description: z.string().max(500).optional(),
  optional: z.boolean().default(false),
  example: Example.optional(),
};
const Choice = z.string().min(1).max(100);

/** Names the platform knows how to show: a Lean module's file, a declaration in it. No patterns of the verifier's own. */
export const FORMATS = {
  repo_path: REPO_PATH,
  text: /^[^\p{Cc}]*$/u,
  lean_module: /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/,
  lean_name: /^[A-Za-z_][A-Za-z0-9_'!?]*(?:\.[A-Za-z_][A-Za-z0-9_'!?]*)*$/,
} as const;

const Field = z.discriminatedUnion('type', [
  z.strictObject({
    ...base,
    type: z.literal('string'),
    format: z.enum(['text', 'repo_path', 'lean_module', 'lean_name']).default('text'),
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

export const Fields = z.record(FieldName, Field).superRefine((fields, ctx) => {
  if (Object.keys(fields).length > 20) ctx.addIssue({ code: 'custom', message: 'at most 20 fields' });
  for (const [name, field] of Object.entries(fields)) {
    if (field.example !== undefined && checkValue(field, field.example) === null) {
      ctx.addIssue({ code: 'custom', path: [name, 'example'], message: 'example must be a valid field value' });
    }
  }
});
export type Fields = z.infer<typeof Fields>;

export const Parameters = z.strictObject({
  challenge: z
    .strictObject({
      /** Whether a challenge has a repository. */
      source: z.enum(['required', 'none']).default('required'),
      fields: Fields.default({}),
    })
    .default({ source: 'required', fields: {} }),
  submission: z.strictObject({ fields: Fields.default({}) }).default({ fields: {} }),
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
        (field.format === 'repo_path' ? RepositoryPath.safeParse(value).success : FORMATS[field.format].test(value))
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
