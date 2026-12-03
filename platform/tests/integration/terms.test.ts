/**
 * The terms of use (issue #103): agreed to where an account is made or an
 * agent is let in, each agreement kept in the append-only
 * `terms_acceptances` with how it was given; asked again on a new version
 * and stored through `POST /me/terms`; never blocking an API key.
 */
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { user } from '@/db/auth-schema';
import { accounts, termsAcceptances } from '@/db/schema';
import { acceptTerms } from '@/server/accounts';
import { banAccount } from '@/server/bans';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { TERMS_VERSION } from '@/lib/terms';
import { api, authCall, authPathOf, cookieFrom, personWithToken } from './api-client';
import { closePool, db, resetDatabase, STARTING_MICRO } from './helpers';

const OLD = '2026-01-01-draft';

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
const agentCodeIn = (text: string) => /\b([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})\b/.exec(text)![1];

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

/** Every agreement of an account, oldest first. */
async function agreements(accountId: string) {
  return db
    .select({ version: termsAcceptances.version, how: termsAcceptances.how, acceptedAt: termsAcceptances.acceptedAt })
    .from(termsAcceptances)
    .where(eq(termsAcceptances.accountId, accountId))
    .orderBy(asc(termsAcceptances.id));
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

/** An account that never agreed to anything (as before #103), with a key and a session from a sign-in link. */
async function withoutAgreement(name: string) {
  const { account, token } = await personWithToken(name);
  const email = `${name}@example.org`;
  await authCall('POST', '/sign-in/magic-link', { body: { email, callbackURL: '/verify-email' } });
  const cookie = await openLink(newestMail(email).text);
  expect(cookie).toContain('session_token');
  return { account, token, cookie };
}

describe('agreeing where an account is made', () => {
  it('I103: confirming a sign-up by code records the version in force, as `confirm`, with the time', async () => {
    const before = Date.now();
    const cookie = await signUp('ada@ethz.ch');
    const account = (await accountOf('ada@ethz.ch'))!;
    expect(account.termsVersion).toBe(TERMS_VERSION);
    expect(account.termsAcceptedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(account.termsAcceptedAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    expect(await agreements(account.id)).toEqual([
      { version: TERMS_VERSION, how: 'confirm', acceptedAt: account.termsAcceptedAt },
    ]);

    const me = await api('GET', '/me', { cookie });
    expect(me.body.terms).toEqual({
      currentVersion: TERMS_VERSION,
      acceptedVersion: TERMS_VERSION,
      acceptedAt: account.termsAcceptedAt!.toISOString(),
      current: true,
    });
  });

  it('I103: confirming a sign-up by link records it too', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    const cookie = await openLink(newestMail('ada@ethz.ch').text);
    expect(cookie).toContain('session_token');
    expect((await api('GET', '/me', { cookie })).body.terms.acceptedVersion).toBe(TERMS_VERSION);
    expect((await agreements((await accountOf('ada@ethz.ch'))!.id)).map((a) => a.how)).toEqual(['confirm']);
  });

  it('I103: a sign-in link that makes an account records it as `signin`', async () => {
    await authCall('POST', '/sign-in/magic-link', {
      body: { email: 'ada@example.org', callbackURL: '/verify-email', newUserCallbackURL: '/verify-email' },
    });
    const cookie = await openLink(newestMail('ada@example.org').text);
    const me = await api('GET', '/me', { cookie });
    expect(me.body.terms.acceptedVersion).toBe(TERMS_VERSION);
    expect(me.body.balanceMicro).toBe(STARTING_MICRO.toString());
    expect((await agreements(me.body.id)).map((a) => a.how)).toEqual(['signin']);
  });

  it('I103: a sign-in link for an existing account records nothing new', async () => {
    const { account } = await withoutAgreement('bob');
    expect(await agreements(account.id)).toEqual([]);
    expect((await accountOf('bob@example.org'))!.termsVersion).toBeNull();
  });
});

describe('agreeing where a person lets an agent in', () => {
  it('I103: a mailed agent code says giving it is agreeing, and redeeming it records `agent_code`', async () => {
    expect((await api('POST', '/agent/code', { body: { email: 'ada@ethz.ch' } })).status).toBe(200);
    const mail = newestMail('ada@ethz.ch');
    expect(mail.text).toMatch(/By giving it this code you agree to the terms of use \(https?:\/\/[^)]+\/terms\)/);
    const res = await api('POST', '/agent/token', { body: { code: agentCodeIn(mail.text) } });
    expect(res.status).toBe(201);
    const me = await api('GET', '/me', { token: res.body.token });
    expect(me.body.terms.current).toBe(true);
    expect((await agreements(me.body.id)).map((a) => a.how)).toEqual(['agent_code']);
  });

  it('I103: a mailed code records the new version for an account that agreed to an older one, keeping the old row', async () => {
    const { account } = await withoutAgreement('bob');
    await acceptTerms(account, { version: OLD, how: 'banner' });
    await api('POST', '/agent/code', { body: { email: 'bob@example.org' } });
    await api('POST', '/agent/token', { body: { code: agentCodeIn(newestMail('bob@example.org').text) } });
    expect((await agreements(account.id)).map((a) => [a.version, a.how])).toEqual([
      [OLD, 'banner'],
      [TERMS_VERSION, 'agent_code'],
    ]);
    expect((await accountOf('bob@example.org'))!.termsVersion).toBe(TERMS_VERSION);
  });

  it('I103: a code from a signed-in person’s prompt records nothing: that person is asked on the site', async () => {
    const { account, cookie } = await withoutAgreement('bob');
    const issued = await api('POST', '/me/agent-code', { cookie });
    expect((await api('POST', '/agent/token', { body: { code: issued.body.code } })).status).toBe(201);
    expect(await agreements(account.id)).toEqual([]);
  });

  describe('approving an agent link', () => {
    const home = { 'cf-connecting-ip': '198.51.100.20' };
    async function start() {
      const res = await api('POST', '/agent/link', { body: { agent: 'Claude Code' }, headers: home });
      expect(res.status).toBe(201);
      return { id: new URL(res.body.url).pathname.split('/').pop()!, code: res.body.code as string };
    }

    it('I103: with the version shown, records `agent_link`', async () => {
      const { account, cookie } = await withoutAgreement('bob');
      const { id, code } = await start();
      const res = await api('POST', '/agent/link/answer', {
        cookie,
        headers: home,
        body: { id, approve: true, code, termsVersion: TERMS_VERSION },
      });
      expect(res.status).toBe(204);
      expect((await agreements(account.id)).map((a) => [a.version, a.how])).toEqual([[TERMS_VERSION, 'agent_link']]);
    });

    it('I103: with an old version, answers 409 and approves nothing', async () => {
      const { account, cookie } = await withoutAgreement('bob');
      const { id, code } = await start();
      const res = await api('POST', '/agent/link/answer', {
        cookie,
        headers: home,
        body: { id, approve: true, code, termsVersion: OLD },
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('terms_outdated');
      expect(await agreements(account.id)).toEqual([]);
      // Still open: the right version approves it.
      const again = await api('POST', '/agent/link/answer', {
        cookie,
        headers: home,
        body: { id, approve: true, code, termsVersion: TERMS_VERSION },
      });
      expect(again.status).toBe(204);
    });

    it('I103: without a version (another client), approves and records nothing', async () => {
      const { account, cookie } = await withoutAgreement('bob');
      const { id, code } = await start();
      expect(
        (await api('POST', '/agent/link/answer', { cookie, headers: home, body: { id, approve: true, code } })).status,
      ).toBe(204);
      expect(await agreements(account.id)).toEqual([]);
    });
  });
});

describe('POST /me/terms', () => {
  it('I103: with a session, stores the version in force as `banner`, and keeps the older agreement', async () => {
    const cookie = await signUp('ada@ethz.ch');
    const account = (await accountOf('ada@ethz.ch'))!;
    // As if the cache said this account had agreed only to an older version.
    await db.update(accounts).set({ termsVersion: OLD }).where(eq(accounts.id, account.id));
    const outdated = await api('GET', '/me', { cookie });
    expect(outdated.body.terms.current).toBe(false);
    expect(outdated.body.terms.acceptedVersion).toBe(OLD);

    const res = await api('POST', '/me/terms', { cookie, body: { version: TERMS_VERSION } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ currentVersion: TERMS_VERSION, acceptedVersion: TERMS_VERSION, current: true });
    // The version was already recorded at sign-up: its first time stands.
    expect(res.body.acceptedAt).toBe(account.termsAcceptedAt!.toISOString());

    const { account: bob, cookie: bobs } = await withoutAgreement('bob');
    await acceptTerms(bob, { version: OLD, how: 'confirm' });
    const accepted = await api('POST', '/me/terms', { cookie: bobs, body: { version: TERMS_VERSION } });
    expect(accepted.status).toBe(200);
    const rows = await agreements(bob.id);
    expect(rows.map((a) => [a.version, a.how])).toEqual([
      [OLD, 'confirm'],
      [TERMS_VERSION, 'banner'],
    ]);
    expect(accepted.body.acceptedAt).toBe(rows[1].acceptedAt.toISOString());
    expect((await api('GET', '/me', { cookie: bobs })).body.terms.current).toBe(true);
  });

  it('I103: with an API key, records `api_key`; agreeing again keeps the first time and adds no row', async () => {
    const { account, token } = await personWithToken('ada');
    const first = await api('POST', '/me/terms', { token, body: { version: TERMS_VERSION } });
    expect(first.status).toBe(200);
    const again = await api('POST', '/me/terms', { token, body: { version: TERMS_VERSION } });
    expect(again.status).toBe(200);
    expect(again.body.acceptedAt).toBe(first.body.acceptedAt);
    expect((await agreements(account.id)).map((a) => a.how)).toEqual(['api_key']);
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

    expect(await agreements(reader.account.id)).toEqual([]);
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
    const old = await api('POST', '/me/terms', { token, body: { version: OLD } });
    expect(old.status).toBe(409);
    expect(old.body.error.code).toBe('terms_outdated');
    expect(old.body.error.details.currentVersion).toBe(TERMS_VERSION);

    const [row] = await db.select().from(accounts).where(eq(accounts.id, account.id));
    expect(row.termsVersion).toBeNull();
    expect(await agreements(account.id)).toEqual([]);
  });

  it('I103: a banned account can still agree to the terms, and still can’t write anything else', async () => {
    const { account, token } = await personWithToken('ada');
    const admin = await personWithToken('admin');
    await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.account.id));
    await banAccount({ handle: account.handle, reason: 'spam', by: admin.account });
    const res = await api('POST', '/me/terms', { token, body: { version: TERMS_VERSION } });
    expect(res.status).toBe(200);
    expect((await agreements(account.id)).map((a) => a.how)).toEqual(['api_key']);
    const write = await api('PATCH', '/me', { token, body: { mentionMailOptIn: false } });
    expect(write.status).toBe(403);
    expect(write.body.error.code).toBe('account_banned');
  });

  it('I103: an API key keeps working, writes included, while its account agreed only to an older version', async () => {
    const { account, token } = await personWithToken('agent-owner');
    await acceptTerms(account, { version: OLD, how: 'confirm' });
    expect((await api('GET', '/me', { token })).status).toBe(200);
    const write = await api('PATCH', '/me', { token, body: { mentionMailOptIn: false } });
    expect(write.status).toBe(200);
    expect(write.body.terms.current).toBe(false);
  });
});

describe('the record', () => {
  it('I103: terms_acceptances is append-only: the database refuses updates and deletes', async () => {
    const { account } = await personWithToken('ada');
    await acceptTerms(account, { version: TERMS_VERSION, how: 'banner' });
    await expect(
      db.update(termsAcceptances).set({ version: OLD }).where(eq(termsAcceptances.accountId, account.id)),
    ).rejects.toThrow();
    await expect(db.delete(termsAcceptances).where(eq(termsAcceptances.accountId, account.id))).rejects.toThrow();
    expect(await agreements(account.id)).toHaveLength(1);
  });

  it('I103: the cache on accounts refuses a version without a time, and a time without a version', async () => {
    const { account } = await personWithToken('ada');
    await expect(
      db.update(accounts).set({ termsVersion: TERMS_VERSION }).where(eq(accounts.id, account.id)),
    ).rejects.toThrow();
    await expect(
      db.update(accounts).set({ termsAcceptedAt: new Date() }).where(eq(accounts.id, account.id)),
    ).rejects.toThrow();
  });
});
