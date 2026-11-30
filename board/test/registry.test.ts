import { describe, expect, it } from 'vitest';
import { Registry } from '../src/registry.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);

describe('BOARD-AC8: a key belongs to one account, and an account has a few keys', () => {
  it('BOARD-AC8 registers a key, and registering it again changes nothing', () => {
    const r = new Registry(':memory:');
    expect(r.register(A, 'Ada', 1, 5)).toEqual({ status: 'created' });
    expect(r.register(A, 'ada', 2, 5)).toEqual({ status: 'exists' });
    expect(r.handleOf(A)).toBe('ada');
  });

  it('BOARD-AC8 refuses a key that already belongs to another account', () => {
    const r = new Registry(':memory:');
    r.register(A, 'ada', 1, 5);
    expect(r.register(A, 'grace', 2, 5)).toEqual({ status: 'conflict', handle: 'ada' });
    expect(r.handleOf(A)).toBe('ada');
  });

  it('BOARD-AC8 caps the active keys per account', () => {
    const r = new Registry(':memory:');
    expect(r.register(A, 'ada', 1, 2).status).toBe('created');
    expect(r.register(B, 'ada', 2, 2).status).toBe('created');
    expect(r.register(C, 'ada', 3, 2)).toEqual({ status: 'limit' });
    expect(r.register(C, 'grace', 3, 2).status).toBe('created');
  });

  it('BOARD-AC9 a revoked key stops being active, frees a place, and can never come back', () => {
    const r = new Registry(':memory:');
    r.register(A, 'ada', 1, 1);
    expect(r.revoke(A, 5)).toBe(true);
    expect(r.revoke(A, 6)).toBe(false);
    expect(r.handleOf(A)).toBeNull();
    expect(r.register(A, 'ada', 7, 1)).toEqual({ status: 'revoked' });
    expect(r.register(B, 'ada', 8, 1).status).toBe('created');
  });

  it('BOARD-AC10 revokes every key of an account at once', () => {
    const r = new Registry(':memory:');
    r.register(A, 'ada', 1, 5);
    r.register(B, 'ada', 2, 5);
    r.register(C, 'grace', 3, 5);
    expect(r.revokeAll('ADA', 9)).toBe(2);
    expect(r.handles()).toEqual(['grace']);
    expect(r.keysOf('ada')).toEqual([]);
  });

  it('BOARD-AC11 lists an account’s active keys oldest first', () => {
    const r = new Registry(':memory:');
    r.register(B, 'ada', 2, 5);
    r.register(A, 'ada', 1, 5);
    expect(r.keysOf('ada')).toEqual([A, B]);
  });
});
