import { describe, expect, it } from 'vitest';
import { isUniqueViolation, pgConstraint } from '@/db/errors';

// Drizzle wraps the `pg` error: the code and the constraint are on its `cause`.
const wrapped = (code: string, constraint?: string) =>
  Object.assign(new Error('Failed query'), { cause: Object.assign(new Error('duplicate key'), { code, constraint }) });

describe('database errors', () => {
  it('I27: the constraint is read through the wrapper', () => {
    const err = wrapped('23505', 'challenges_locator_key');
    expect(isUniqueViolation(err)).toBe(true);
    expect(pgConstraint(err)).toBe('challenges_locator_key');
    expect(pgConstraint(wrapped('23505'))).toBeUndefined();
    expect(pgConstraint(new Error('x'))).toBeUndefined();
    expect(pgConstraint(null)).toBeUndefined();
  });
});
