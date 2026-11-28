/**
 * The terms of use (issue #103): agreed to at sign-up, with the version and
 * the time stored on the account; asked again when the version changes, and
 * stored through `POST /me/terms`; never blocking an API key.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { user } from '@/db/auth-schema';
import { accounts } from '@/db/schema';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { TERMS_VERSION } from '@/lib/terms';
import { api, authCall, authPathOf, cookieFrom, personWithToken } from './api-client';
import { closePool, db, resetDatabase, STARTING_MICRO } from './helpers';

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
  process.env.STARTING_BALANCE_MICRO = STARTING_MICRO.toString();
});
afterAll(closePool);

function newestMail(to: string) {
  const mail = devOutbox().findLast((m) => m.to === to);
  if (!mail) throw new Error(`no mail to ${to}`);
  return mail;
}

const codeIn = (text: string) => /\b(\d{6})\b/.exec(text)![1];
const linkIn = (text: string) => new URL(/https?:\/\/\S+/.exec(text)![0]);

async function openLink(text: string): Promise<string> {
  const link = linkIn(text);
  return cookieFrom(await authCall('GET', `${authPathOf(link)}${link.search}`));
}

async function accountOf(email: string) {
  const [row] = await db
    .select({ account: accounts })
    .from(accounts)
    .innerJoin(user, eq(user.id, accounts.userId))
    .where(eq(user.email, email));
  return row?.account ?? null;
}

/** A confirmed sign-up by the mailed code: the session cookie. */
async function signUp(email: string): Promise<string> {
  await api('POST', '/onboarding', { body: { email } });
  const res = await authCall('POST', '/email-otp/verify-email', {
    body: { email, otp: codeIn(newestMail(email).text) },
  });
  expect(res.status).toBe(200);
  return cookieFrom(res);
}

async function setAccepted(accountId: string, version: string | null) {
  await db
    .update(accounts)
    .set({ termsVersion: version, termsAcceptedAt: version ? new Date('2026-01-01T00:00:00Z') : null })
    .where(eq(accounts.id, accountId));
}

describe('agreeing at sign-up', () => {
  it('I103: confirming a sign-up by code stores the terms version in force, and when', async () => {
    const before = Date.now();
    const cookie = await signUp('ada@ethz.ch');
    const account = (await accountOf('ada@ethz.ch'))!;
    expect(account.termsVersion).toBe(TERMS_VERSION);
    expect(account.termsAcceptedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(account.termsAcceptedAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1000);

    const me = await api('GET', '/me', { cookie });
    expect(me.body.terms).toEqual({
      currentVersion: TERMS_VERSION,
      acceptedVersion: TERMS_VERSION,
      acceptedAt: account.termsAcceptedAt!.toISOString(),
      current: true,
    });
  });

  it('I103: confirming a sign-up by link stores it too', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    const cookie = await openLink(newestMail('ada@ethz.ch').text);
    expect(cookie).toContain('session_token');
    expect((await api('GET', '/me', { cookie })).body.terms.acceptedVersion).toBe(TERMS_VERSION);
  });

  it('I103: an account made without the sign-up form (a sign-in link, an agent code) has agreed to nothing', async () => {
    await authCall('POST', '/sign-in/magic-link', {
      body: { email: 'ada@example.org', callbackURL: '/verify-email', newUserCallbackURL: '/verify-email' },
    });
    const cookie = await openLink(newestMail('ada@example.org').text);
    const me = await api('GET', '/me', { cookie });
    expect(me.body.terms).toEqual({
      currentVersion: TERMS_VERSION,
      acceptedVersion: null,
      acceptedAt: null,
      current: false,
    });

    await api('POST', '/agent/code', { body: { email: 'bob@ethz.ch' } });
    const code = /\b([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})\b/.exec(newestMail('bob@ethz.ch').text)![1];
    const token = (await api('POST', '/agent/token', { body: { code } })).body.token;
    expect((await api('GET', '/me', { token })).body.terms.acceptedVersion).toBeNull();
  });
});

describe('POST /me/terms', () => {
  it('I103: stores the version in force for an account that agreed to an older one, and GET /me says so', async () => {
    const cookie = await signUp('ada@ethz.ch');
    const account = (await accountOf('ada@ethz.ch'))!;
    await setAccepted(account.id, '2026-01-01-draft');
    const outdated = await api('GET', '/me', { cookie });
    expect(outdated.body.terms.current).toBe(false);
    expect(outdated.body.terms.acceptedVersion).toBe('2026-01-01-draft');

    const res = await api('POST', '/me/terms', { cookie, body: { version: TERMS_VERSION } });
    expect(res.status).toBe(200);
    expect(res.body.currentVersion).toBe(TERMS_VERSION);
    expect(res.body.acceptedVersion).toBe(TERMS_VERSION);
    expect(res.body.current).toBe(true);
    const stored = (await accountOf('ada@ethz.ch'))!;
    expect(stored.termsVersion).toBe(TERMS_VERSION);
    expect(stored.termsAcceptedAt!.toISOString()).toBe(res.body.acceptedAt);
    expect(stored.termsAcceptedAt!.getTime()).toBeGreaterThan(new Date('2026-01-01T00:00:00Z').getTime());
    expect((await api('GET', '/me', { cookie })).body.terms.current).toBe(true);
  });

  it('I103: agreeing again to the same version keeps the first time', async () => {
    const { account, token } = await personWithToken('ada');
    const first = await api('POST', '/me/terms', { token, body: { version: TERMS_VERSION } });
    expect(first.status).toBe(200);
    const again = await api('POST', '/me/terms', { token, body: { version: TERMS_VERSION } });
    expect(again.status).toBe(200);
    expect(again.body.acceptedAt).toBe(first.body.acceptedAt);
    const [row] = await db.select().from(accounts).where(eq(accounts.id, account.id));
    expect(row.termsAcceptedAt!.toISOString()).toBe(first.body.acceptedAt);
  });

  it('I103: needs a session or a key with the trade scope', async () => {
    const anonymous = await api('POST', '/me/terms', { body: { version: TERMS_VERSION } });
    expect(anonymous.status).toBe(401);

    const reader = await personWithToken('reader', ['read']);
    const readOnly = await api('POST', '/me/terms', { token: reader.token, body: { version: TERMS_VERSION } });
    expect(readOnly.status).toBe(403);
    expect(readOnly.body.error.code).toBe('forbidden');

    const bad = await api('POST', '/me/terms', { token: 'px_live_nope', body: { version: TERMS_VERSION } });
    expect(bad.status).toBe(401);

    const [row] = await db.select().from(accounts).where(eq(accounts.id, reader.account.id));
    expect(row.termsVersion).toBeNull();
  });

  it('I103: validates its input, and refuses any version but the one in force', async () => {
    const { account, token } = await personWithToken('ada');
    for (const body of [
      {},
      { version: '' },
      { version: 42 },
      { version: 'x'.repeat(65) },
      { version: TERMS_VERSION, extra: true },
    ]) {
      const res = await api('POST', '/me/terms', { token, body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    }
    const old = await api('POST', '/me/terms', { token, body: { version: '2026-01-01-draft' } });
    expect(old.status).toBe(409);
    expect(old.body.error.code).toBe('terms_outdated');
    expect(old.body.error.details.currentVersion).toBe(TERMS_VERSION);

    const [row] = await db.select().from(accounts).where(eq(accounts.id, account.id));
    expect(row.termsVersion).toBeNull();
    expect(row.termsAcceptedAt).toBeNull();
  });

  it('I103: an API key keeps working, writes included, while its account agreed only to an older version', async () => {
    const { account, token } = await personWithToken('agent-owner');
    await setAccepted(account.id, '2026-01-01-draft');
    expect((await api('GET', '/me', { token })).status).toBe(200);
    const write = await api('PATCH', '/me', { token, body: { mentionMailOptIn: false } });
    expect(write.status).toBe(200);
    expect(write.body.terms.current).toBe(false);
  });

  it('I103: the database refuses a version without a time, and a time without a version', async () => {
    const { account } = await personWithToken('ada');
    await expect(
      db.update(accounts).set({ termsVersion: TERMS_VERSION }).where(eq(accounts.id, account.id)),
    ).rejects.toThrow();
    await expect(
      db.update(accounts).set({ termsAcceptedAt: new Date() }).where(eq(accounts.id, account.id)),
    ).rejects.toThrow();
  });
});
