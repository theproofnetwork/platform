import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { user } from '@/db/auth-schema';
import { ensureAccountForUser } from '@/server/accounts';
import { getAuth } from '@/server/better-auth';
import { authCall, cookieFrom } from './api-client';
import { db } from './helpers';

const PASSWORD = 'test-password-long-enough';

/**
 * A person with a trader account and a signed-in browser session: the cookie as the sign-in sets it. For the
 * endpoints a session alone may call (`POST /me/handle`, `POST /me/delete`, like minting a token). `userName`
 * defaults to `name`; pass `''` for a person who has not given a name yet (the first-name step of sign-up). `email`
 * defaults to `<name>@example.org`; give an address of an allowed institution to also sign up with it.
 */
export async function personWithSession(name: string, userName: string = name, email: string = `${name}@example.org`) {
  const id = randomUUID();
  await db.insert(user).values({ id, name: userName, email, emailVerified: true });
  const ctx = await getAuth().$context;
  await ctx.internalAdapter.linkAccount({
    providerId: 'credential',
    accountId: id,
    userId: id,
    password: await ctx.password.hash(PASSWORD),
  });
  const account = await ensureAccountForUser({ id, name: userName, email });
  const res = await signIn(email);
  return { account, cookie: res.cookie, email, userId: id };
}

/** Signs `email` in with the password every `personWithSession` has: its cookie, and the response. */
export async function signIn(email: string) {
  const res = await authCall('POST', '/sign-in/email', { body: { email, password: PASSWORD } });
  return { status: res.status, cookie: cookieFrom(res), response: res };
}

export async function expectSignedIn(email: string) {
  const res = await signIn(email);
  expect(res.status).toBe(200);
  return res.cookie;
}
