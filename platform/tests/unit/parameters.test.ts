import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkValues, Parameters, valueOf, type Values } from '@/lib/contract/parameters';
import { LEAN } from '../../scripts/stand-in';

const fields = Parameters.parse({
  challenge: {
    fields: {
      name: { type: 'string', label: 'Name', maxLength: 5 },
      module: { type: 'string', label: 'Module', format: 'lean_module', optional: true },
      score: { type: 'integer', label: 'Score', min: 0, max: 10 },
      strict: { type: 'boolean', label: 'Strict' },
      mode: { type: 'choice', label: 'Mode', options: ['a', 'b'] },
      axioms: { type: 'choices', label: 'Axioms', options: ['x', 'y', 'z'] },
    },
  },
}).challenge.fields;
const good: Values = { name: 'n', score: 3, strict: true, mode: 'a', axioms: ['z', 'x'] };

describe('values', () => {
  it('are stored in one way', () =>
    expect(checkValues(fields, good)).toEqual({ values: { ...good, axioms: ['x', 'z'] } }));

  it.each<[string, Values]>([
    ['an unknown field', { ...good, other: 1 }],
    ['a field of all objects', { ...good, constructor: 'x' }],
    ['a text that is too long', { ...good, name: '123456' }],
    ['an empty text', { ...good, name: '' }],
    ['a text with a line break', { ...good, name: 'a\nb' }],
    ['a number as text', { ...good, score: '3' }],
    ['a fraction', { ...good, score: 1.5 }],
    ['a number that is too large', { ...good, score: 11 }],
    ['no number', { ...good, score: NaN }],
    ['another option', { ...good, mode: 'c' }],
    ['an option twice', { ...good, axioms: ['x', 'x'] }],
    ['an option that isn’t one', { ...good, axioms: ['w'] }],
    ['a module that is a path', { ...good, module: '../x' }],
    ['a module that is a flag', { ...good, module: '-x' }],
    ['a missing field', { score: 3, strict: true, mode: 'a', axioms: [] }],
  ])('are refused with %s', (_, values) => expect(checkValues(fields, values)).toHaveProperty('problem'));

  it('that are stored are accepted again, unchanged', () =>
    fc.assert(
      fc.property(
        fc.subarray(['x', 'y', 'z']),
        fc.integer({ min: 0, max: 10 }),
        fc.boolean(),
        (axioms, score, strict) => {
          const once = checkValues(fields, { ...good, axioms: axioms.toReversed(), score, strict });
          if (!('values' in once)) throw new Error(once.problem);
          expect(checkValues(fields, once.values)).toEqual(once);
        },
      ),
    ));

  it('say what they name', () => {
    const values = { module: 'A.B', theorem: 'A.t' };
    expect(valueOf(LEAN.challenge.fields, 'lean_module', values)).toBe('A.B');
    expect(valueOf(LEAN.challenge.fields, 'lean_name', values)).toBe('A.t');
    expect(valueOf(fields, 'lean_module', good)).toBeNull();
  });
});

describe('fields', () => {
  it.each([
    ['a name that isn’t one', { 'A b': { type: 'boolean', label: 'x' } }],
    ['no label', { a: { type: 'boolean' } }],
    ['a pattern', { a: { type: 'string', label: 'x', pattern: '(a+)+$' } }],
    ['another type', { a: { type: 'object', label: 'x' } }],
    ['no options', { a: { type: 'choice', label: 'x', options: [] } }],
    ['too many', Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`f${i}`, { type: 'boolean', label: 'x' }]))],
  ])('are refused with %s', (_, f) => expect(Parameters.safeParse({ submission: { fields: f } }).success).toBe(false));
});
