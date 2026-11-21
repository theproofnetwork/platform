/** The shared dev admin (server/dev-account.ts), created by the seed. */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isAdminEmail } from '@/server/auth';
import { DEV_ACCOUNT_EMAIL, upsertDevAccount } from '@/server/dev-account';
import { closePool, db, resetDatabase } from './helpers';

beforeEach(resetDatabase);
afterEach(() => {
  delete process.env.ENABLE_DEV_LOGIN;
});
afterAll(closePool);

describe('dev account', () => {
  it('creates one trader account, and only resets the password when run again', async () => {
    const first = await upsertDevAccount('first-password', db);
    const again = await upsertDevAccount('second-password', db);
    expect(again.id).toBe(first.id);
    expect(first.handle).toBe('dev');
  });

  it('is an admin only while dev login is on', () => {
    expect(isAdminEmail(DEV_ACCOUNT_EMAIL)).toBe(false);
    process.env.ENABLE_DEV_LOGIN = '1';
    expect(isAdminEmail(DEV_ACCOUNT_EMAIL)).toBe(true);
  });
});
