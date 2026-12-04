import { afterEach, describe, expect, it, vi } from 'vitest';
import { DELETED_NAME, DELETION_GRACE_DAYS, tombstoneHandle } from '@/lib/deleted-accounts';
import { handleShapeProblem, isReservedHandle } from '@/lib/handles';
import { deletionRefusedReason, emailHash } from '@/server/deletion';

afterEach(() => vi.unstubAllEnvs());

const ID = '3f2b8c1e-9a7d-4e5f-8b6a-0c1d2e3f4a5b';

describe('F-360: what a tombstone is called', () => {
  it('F-360-AC13: is "Deleted user", with the handle `deleted-` and the start of the id', () => {
    expect(DELETED_NAME).toBe('Deleted user');
    expect(tombstoneHandle(ID)).toBe('deleted-3f2b8c1e');
    expect(tombstoneHandle(ID, 12)).toBe('deleted-3f2b8c1e9a7d');
    expect(DELETION_GRACE_DAYS).toBe(7);
  });

  it('F-360-AC13: is a well-formed handle that nobody can choose', () => {
    expect(handleShapeProblem(tombstoneHandle(ID))).toBeNull();
    expect(handleShapeProblem(tombstoneHandle(ID, 32))).toEqual(expect.any(String)); // over 30: only the last resort
    expect(isReservedHandle(tombstoneHandle(ID))).toBe(true);
  });
});

describe('F-360: the kept hash of an address', () => {
  it('F-360-AC15: is a keyed hash: hex, not the address, the same for the same address in any spelling', () => {
    const hash = emailHash('Ada@Ethz.ch')!;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain('ada');
    expect(emailHash('  ada@ethz.ch ')).toBe(hash);
    expect(emailHash('ada@ethz.ch')).toBe(hash);
    expect(emailHash('bob@ethz.ch')).not.toBe(hash);
  });

  it('F-360-AC15: depends on the key, so the database alone cannot be searched for guessed addresses', () => {
    const withDefault = emailHash('ada@ethz.ch');
    vi.stubEnv('DELETED_EMAIL_SECRET', 'another key');
    const withOther = emailHash('ada@ethz.ch');
    expect(withOther).not.toBe(withDefault);
    expect(withOther).toMatch(/^[0-9a-f]{64}$/);
  });

  it('F-360-AC15: has no key in production unless one is set, and then there is no hash', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('DELETED_EMAIL_SECRET', '');
    expect(emailHash('ada@ethz.ch')).toBeNull();
    vi.stubEnv('DELETED_EMAIL_SECRET', 'a production key');
    expect(emailHash('ada@ethz.ch')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('F-360: who cannot delete their account', () => {
  const plain = { isAdmin: false, isPlatform: false, isHouse: false, userId: 'u1', deletedAt: null };

  it('F-360-AC14: not the house, the platform’s account, an admin, an account that is gone or one with no sign-in', () => {
    expect(deletionRefusedReason(plain)).toBeNull();
    expect(deletionRefusedReason({ ...plain, isHouse: true })).toEqual(expect.any(String));
    expect(deletionRefusedReason({ ...plain, isPlatform: true })).toEqual(expect.any(String));
    expect(deletionRefusedReason({ ...plain, isAdmin: true })).toEqual(expect.any(String));
    expect(deletionRefusedReason({ ...plain, userId: null })).toEqual(expect.any(String));
    expect(deletionRefusedReason({ ...plain, deletedAt: new Date() })).toEqual(expect.any(String));
  });
});
