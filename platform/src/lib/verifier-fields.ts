import type { Field } from './contract/parameters';

/**
 * What a verifier's field takes, in a few words, for its page (#78: "which parameters the verifier exposes and what
 * submissions have to provide"): "Lean module name", "a whole number from 1 to 9", "one of: strict, loose".
 * Client-safe. The labels and options are the verifier's own text: render them as text, never as markup.
 */
export function fieldKind(field: Field): string {
  switch (field.type) {
    case 'string':
      return field.format === 'lean_module'
        ? 'Lean module name'
        : field.format === 'lean_name'
          ? 'Lean name'
          : `text, at most ${field.maxLength} characters`;
    case 'integer':
      return field.min !== undefined && field.max !== undefined
        ? `a whole number from ${field.min} to ${field.max}`
        : field.min !== undefined
          ? `a whole number, at least ${field.min}`
          : field.max !== undefined
            ? `a whole number, at most ${field.max}`
            : 'a whole number';
    case 'boolean':
      return 'yes or no';
    case 'choice':
      return `one of: ${field.options.join(', ')}`;
    case 'choices':
      return `any of: ${field.options.join(', ')}`;
  }
}

/** The market list's search for a verifier's markets (`lib/query.ts`, `verifier:` matches its name). */
export function verifierMarketsQuery(name: string): string {
  return `verifier:"${name.replace(/"/g, ' ').replace(/\s+/g, ' ').trim()}"`;
}
