import { describe, expect, it } from 'vitest';
import { Parameters } from '@/lib/contract/parameters';
import { parseSearch } from '@/lib/query';
import { fieldKind, verifierMarketsQuery } from '@/lib/verifier-fields';

const fields = Parameters.parse({
  challenge: {
    fields: {
      module: { type: 'string', label: 'Module', format: 'lean_module' },
      theorem: { type: 'string', label: 'Theorem', format: 'lean_name' },
      note: { type: 'string', label: 'Note', maxLength: 80, optional: true },
      score: { type: 'integer', label: 'Score', min: 1, max: 9 },
      floor: { type: 'integer', label: 'Floor', min: 0 },
      any: { type: 'integer', label: 'Any' },
      strict: { type: 'boolean', label: 'Strict' },
      mode: { type: 'choice', label: 'Mode', options: ['strict', 'loose'] },
      tactics: { type: 'choices', label: 'Tactics', options: ['simp', 'omega'] },
    },
  },
}).challenge.fields;

describe('the parameters on a verifier’s page (#78)', () => {
  it('I78: say in a few words what each field takes', () => {
    expect(Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, fieldKind(f)]))).toEqual({
      module: 'Lean module name',
      theorem: 'Lean name',
      note: 'text, at most 80 characters',
      score: 'a whole number from 1 to 9',
      floor: 'a whole number, at least 0',
      any: 'a whole number',
      strict: 'yes or no',
      mode: 'one of: strict, loose',
      tactics: 'any of: simp, omega',
    });
  });
});

describe('the link to a verifier’s markets (#78)', () => {
  it('I78: searches the market list by the verifier’s name, as one quoted value', () => {
    expect(verifierMarketsQuery('Lean 4 + Mathlib')).toBe('verifier:"Lean 4 + Mathlib"');
    const parsed = parseSearch(verifierMarketsQuery('Lean 4 + Mathlib'));
    expect(parsed.errors).toEqual([]);
    expect(parsed.node).toMatchObject({ kind: 'match', field: 'verifier', value: 'Lean 4 + Mathlib' });
  });

  it('I78: a quote in the name can’t end the value early', () => {
    expect(verifierMarketsQuery('Odd "name" here')).toBe('verifier:"Odd name here"');
  });
});
