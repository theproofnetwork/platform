/**
 * Every way in, through the real endpoints: email sign-up confirmed by code
 * or link, a sign-in link, a password, a reset, and an agent's code. Ported
 * from acceptodds' onboarding, magic-link and agent-code tests.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { session, user } from '@/db/auth-schema';
import { accounts, agentCodes } from '@/db/schema';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { pruneUnconfirmedUsers } from '@/server/onboarding';
import { SEED_ACCOUNTS, upsertSeedAccount } from '../../scripts/seed-accounts';
import { api, authCall, authPathOf, cookieFrom } from './api-client';
import { closePool, db, resetDatabase, STARTING_MICRO } from './helpers';

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
  process.env.STARTING_BALANCE_MICRO = STARTING_MICRO.toString();
});
afterEach(() => {
  delete process.env.ADMIN_EMAILS;
});
afterAll(closePool);

function newestMail(to: string) {
  const mail = devOutbox().findLast((m) => m.to === to);
  if (!mail) throw new Error(`no mail to ${to}`);
  return mail;
}

const codeIn = (text: string) => /\b(\d{6})\b/.exec(text)![1];
const linkIn = (text: string) => new URL(/https?:\/\/\S+/.exec(text)![0]);

/** Open a mailed link as the landing page's button would: the session cookie and where it went. */
async function openLink(text: string) {
  const link = linkIn(text);
  const res = await authCall('GET', `${authPathOf(link)}${link.search}`);
  const location = res.headers.get('location');
  return { cookie: cookieFrom(res), location: location ? new URL(location, 'http://test.local') : null };
}

async function accountOf(email: string) {
  const [row] = await db
    .select({ account: accounts })
    .from(accounts)
    .innerJoin(user, eq(user.id, accounts.userId))
    .where(eq(user.email, email));
  return row?.account ?? null;
}

describe('email sign-up', () => {
  it('F-001-AC3 F-001-AC12 refuses an address off the allowlist, and one with a +tag, before any mail', async () => {
    for (const email of ['ada@gmail.com', 'ada+x@ethz.ch']) {
      const res = await api('POST', '/onboarding', { body: { email } });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('email_domain_not_allowed');
    }
    expect(devOutbox()).toHaveLength(0);
  });

  it('F-001-AC1 F-001-AC24 mails a code and a scanner-safe link, and makes no account until confirmed', async () => {
    const res = await api('POST', '/onboarding', { body: { email: 'Ada@ethz.ch', next: '/markets/x' } });
    expect(res.status).toBe(202);
    const mail = newestMail('ada@ethz.ch');
    expect(mail.subject).toMatch(/^\d{6} is your proofexchange confirmation code$/);
    const link = linkIn(mail.text);
    expect(link.pathname).toBe('/sign-in/link');
    expect(link.searchParams.get('to')).toBe('confirm');
    expect(mail.text).not.toContain('/api/auth/verify-email');
    expect(await accountOf('ada@ethz.ch')).toBeNull();
  });

  it('F-001-AC8 F-001-AC13 F-001-AC18 confirms by code: the account, its grant and institution, then a name and a password', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    const res = await authCall('POST', '/email-otp/verify-email', {
      body: { email: 'ada@ethz.ch', otp: codeIn(newestMail('ada@ethz.ch').text) },
    });
    expect(res.status).toBe(200);
    const cookie = cookieFrom(res);

    const account = (await accountOf('ada@ethz.ch'))!;
    expect(account.balanceMicro).toBe(STARTING_MICRO);
    expect(account.institution).toBe('ETH Zurich');
    expect(account.handle).toMatch(/^trader-[0-9a-f]{4}$/);

    const named = await api('PATCH', '/me', { cookie, body: { displayName: 'Ada Lovelace' } });
    expect(named.status).toBe(200);
    expect(named.body.handle).toBe('ada-lovelace');
    expect(named.body.institution).toBe('ETH Zurich');

    expect((await api('POST', '/me/password', { cookie, body: { password: 'short' } })).status).toBe(400);
    expect((await api('POST', '/me/password', { cookie, body: { password: 'correct horse battery' } })).status).toBe(
      204,
    );
    const again = await api('POST', '/me/password', { cookie, body: { password: 'another long password' } });
    expect(again.body.error.code).toBe('password_already_set');

    const signIn = await authCall('POST', '/sign-in/email', {
      body: { email: 'ada@ethz.ch', password: 'correct horse battery' },
    });
    expect(signIn.status).toBe(200);
  });

  it('F-001-AC8 confirms by link, landing on /verify-email with next', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch', next: '/markets/x' } });
    const { cookie, location } = await openLink(newestMail('ada@ethz.ch').text);
    expect(cookie).toContain('session_token');
    expect(location?.pathname).toBe('/verify-email');
    expect(location?.searchParams.get('next')).toBe('/markets/x');
    expect((await api('GET', '/me', { cookie })).status).toBe(200);
  });

  it('F-001-AC5 answers the same for an address with an account, and mails it a sign-in code instead', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    await authCall('POST', '/email-otp/verify-email', {
      body: { email: 'ada@ethz.ch', otp: codeIn(newestMail('ada@ethz.ch').text) },
    });
    const res = await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    expect(res.status).toBe(202);
    const mail = newestMail('ada@ethz.ch');
    expect(mail.subject).toMatch(/sign-in code$/);
    const signIn = await authCall('POST', '/email-otp/verify-email', {
      body: { email: 'ada@ethz.ch', otp: codeIn(mail.text) },
    });
    expect(signIn.status).toBe(200);
    expect(cookieFrom(signIn)).toContain('session_token');
  });

  it('F-001-AC18 never takes a password before the address is proven', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    // Better Auth's own password sign-up is off: no one can attach a password to an address they do not own.
    const res = await authCall('POST', '/sign-up/email', {
      body: { email: 'ada@ethz.ch', password: 'attacker password', name: 'x' },
    });
    expect(res.status).toBe(404);
  });

  it('F-001-AC22 limits sign-up mails per address', async () => {
    for (let i = 0; i < 5; i += 1) await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    const res = await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    expect(res.status).toBe(429);
  });

  it('F-001-AC23 prunes sign-ups never confirmed, and nothing else', async () => {
    await api('POST', '/onboarding', { body: { email: 'gone@ethz.ch' } });
    await api('POST', '/onboarding', { body: { email: 'kept@ethz.ch' } });
    await authCall('POST', '/email-otp/verify-email', {
      body: { email: 'kept@ethz.ch', otp: codeIn(newestMail('kept@ethz.ch').text) },
    });
    const later = new Date(Date.now() + 8 * 86_400_000);
    expect(await pruneUnconfirmedUsers({ now: later }, db)).toBe(1);
    expect(await db.select().from(user).where(eq(user.email, 'kept@ethz.ch'))).toHaveLength(1);
  });
  it('F-001-AC6 F-001-AC7 lets a code fail three times, then refuses even the right one, and works only once', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    const code = codeIn(newestMail('ada@ethz.ch').text);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 3; i += 1) {
      const res = await authCall('POST', '/email-otp/verify-email', { body: { email: 'ada@ethz.ch', otp: wrong } });
      expect(res.status).toBe(400);
    }
    const spent = await authCall('POST', '/email-otp/verify-email', { body: { email: 'ada@ethz.ch', otp: code } });
    expect(spent.status).not.toBe(200);

    // A fresh mail's code works, once.
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    const fresh = codeIn(newestMail('ada@ethz.ch').text);
    const ok = await authCall('POST', '/email-otp/verify-email', { body: { email: 'ada@ethz.ch', otp: fresh } });
    expect(ok.status).toBe(200);
    const again = await authCall('POST', '/email-otp/verify-email', { body: { email: 'ada@ethz.ch', otp: fresh } });
    expect(again.status).not.toBe(200);
  });

  it('F-001-AC4 keeps a password sign-in for an account whose domain left the list, and refuses new sign-ups there', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    const confirmed = await authCall('POST', '/email-otp/verify-email', {
      body: { email: 'ada@ethz.ch', otp: codeIn(newestMail('ada@ethz.ch').text) },
    });
    const cookie = cookieFrom(confirmed);
    await api('POST', '/me/password', { cookie, body: { password: 'correct horse battery' } });

    const dir = mkdtempSync(join(tmpdir(), 'domains-'));
    const path = join(dir, 'institution-domains.json');
    writeFileSync(path, JSON.stringify({ domains: { 'example.org': 'Example University' } }));
    const listed = process.env.INSTITUTION_DOMAINS_PATH;
    process.env.INSTITUTION_DOMAINS_PATH = path;
    try {
      const signIn = await authCall('POST', '/sign-in/email', {
        body: { email: 'ada@ethz.ch', password: 'correct horse battery' },
      });
      expect(signIn.status).toBe(200);
      expect((await api('GET', '/me', { cookie: cookieFrom(signIn) })).status).toBe(200);
      const fresh = await api('POST', '/onboarding', { body: { email: 'bob@ethz.ch' } });
      expect(fresh.body.error.code).toBe('email_domain_not_allowed');
    } finally {
      process.env.INSTITUTION_DOMAINS_PATH = listed;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-001-AC9 F-001-AC10 keeps a sign-in for 30 days, and ends it on sign-out', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    const confirmed = await authCall('POST', '/email-otp/verify-email', {
      body: { email: 'ada@ethz.ch', otp: codeIn(newestMail('ada@ethz.ch').text) },
    });
    const cookie = cookieFrom(confirmed);
    const [row] = await db.select().from(session);
    const days = (row.expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThanOrEqual(30);

    expect((await authCall('POST', '/sign-out', { cookie, body: {} })).status).toBe(200);
    expect((await api('GET', '/me', { cookie })).status).toBe(401);
  });

  it('F-001-AC14 F-001-AC15 lets a signed-in person mint a token, shown once, that is rejected once revoked', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    const confirmed = await authCall('POST', '/email-otp/verify-email', {
      body: { email: 'ada@ethz.ch', otp: codeIn(newestMail('ada@ethz.ch').text) },
    });
    const cookie = cookieFrom(confirmed);
    const minted = await api('POST', '/me/tokens', { cookie, body: { name: 'my agent' } });
    expect(minted.status).toBe(201);
    const { token, record } = minted.body;
    const me = await api('GET', '/me', { token });
    expect(me.body.institution).toBe('ETH Zurich');
    const listed = await api('GET', '/me/tokens', { cookie });
    expect(JSON.stringify(listed.body)).not.toContain(token);

    expect((await api('DELETE', `/me/tokens/${record.id}`, { cookie })).status).toBe(204);
    expect((await api('GET', '/me', { token })).status).toBe(401);
  });
});

describe('sign-in links', () => {
  it('F-001-AC3 F-001-AC11 make a confirmed account for a new listed address, and refuse an unlisted one', async () => {
    const refused = await authCall('POST', '/sign-in/magic-link', {
      body: { email: 'ada@gmail.com', callbackURL: '/verify-email' },
    });
    expect(refused.status).toBe(422);

    const res = await authCall('POST', '/sign-in/magic-link', {
      body: { email: 'ada@example.org', callbackURL: '/verify-email', newUserCallbackURL: '/verify-email' },
    });
    expect(res.status).toBe(200);
    const { cookie } = await openLink(newestMail('ada@example.org').text);
    expect(cookie).toContain('session_token');
    // The account comes with the session's first use, like any confirmed user's.
    expect((await api('GET', '/me', { cookie })).body.institution).toBe('Example University');
    expect((await accountOf('ada@example.org'))?.balanceMicro).toBe(STARTING_MICRO);
  });

  it('F-001-AC19 reset a password through /set-password, ending other sessions', async () => {
    await authCall('POST', '/sign-in/magic-link', { body: { email: 'ada@example.org', callbackURL: '/' } });
    const { cookie: before } = await openLink(newestMail('ada@example.org').text);
    expect((await api('GET', '/me', { cookie: before })).status).toBe(200);
    const res = await authCall('POST', '/request-password-reset', {
      body: { email: 'ada@example.org', redirectTo: '/set-password' },
    });
    expect(res.status).toBe(200);
    const mail = newestMail('ada@example.org');
    expect(mail.subject).toBe('Choose your proofexchange password');
    const opened = await authCall('GET', `${authPathOf(linkIn(mail.text))}${linkIn(mail.text).search}`);
    const token = new URL(opened.headers.get('location')!, 'http://test.local').searchParams.get('token')!;
    const reset = await authCall('POST', '/reset-password', { body: { token, newPassword: 'a new long password' } });
    expect(reset.status).toBe(200);
    expect((await api('GET', '/me', { cookie: before })).status).toBe(401);
    const signIn = await authCall('POST', '/sign-in/email', {
      body: { email: 'ada@example.org', password: 'a new long password' },
    });
    expect(signIn.status).toBe(200);
  });
});

describe('agent codes', () => {
  it('F-001-AC20 make an account for a new address, and trade the mailed code for a token, once', async () => {
    expect((await api('POST', '/agent/code', { body: { email: 'ada@gmail.com' } })).status).toBe(422);
    expect((await api('POST', '/agent/code', { body: { email: 'ada@ethz.ch' } })).status).toBe(200);
    const mail = newestMail('ada@ethz.ch');
    expect(mail.subject).toMatch(/agent code$/);
    const code = codeIn(mail.text);

    const wrong = await api('POST', '/agent/token', { body: { email: 'ada@ethz.ch', code: '000000' } });
    expect(wrong.body.error.code).toBe('invalid_code');

    const res = await api('POST', '/agent/token', { body: { email: 'ada@ethz.ch', code } });
    expect(res.status).toBe(201);
    expect(res.body.token).toMatch(/^px_live_/);
    expect(res.body.record.name).toBe('ai-agent');
    const me = await api('GET', '/me', { token: res.body.token });
    expect(me.body.institution).toBe('ETH Zurich');
    expect(me.body.balanceMicro).toBe(STARTING_MICRO.toString());

    expect((await api('POST', '/agent/token', { body: { email: 'ada@ethz.ch', code } })).status).toBe(422);
    expect(await db.select().from(agentCodes)).toHaveLength(0);
  });

  it('F-001-AC21 give a signed-in person a code for their agent, by session only', async () => {
    await api('POST', '/onboarding', { body: { email: 'ada@ethz.ch' } });
    const confirmed = await authCall('POST', '/email-otp/verify-email', {
      body: { email: 'ada@ethz.ch', otp: codeIn(newestMail('ada@ethz.ch').text) },
    });
    const cookie = cookieFrom(confirmed);
    const issued = await api('POST', '/me/agent-code', { cookie });
    expect(issued.status).toBe(201);
    expect(issued.body.email).toBe('ada@ethz.ch');
    const redeemed = await api('POST', '/agent/token', { body: { email: 'ada@ethz.ch', code: issued.body.code } });
    expect(redeemed.status).toBe(201);
    const byToken = await api('POST', '/me/agent-code', { token: redeemed.body.token });
    expect(byToken.body.error.code).toBe('session_required');
  });
});

describe("the seed's accounts", () => {
  async function signIn(email: string) {
    const res = await authCall('POST', '/sign-in/email', { body: { email, password: 'seed-password-long' } });
    expect(res.status).toBe(200);
    return cookieFrom(res);
  }

  it('sign in with a password like anyone, and the admin is one through ADMIN_EMAILS', async () => {
    process.env.ADMIN_EMAILS = SEED_ACCOUNTS.admin.email;
    const first = await upsertSeedAccount('dev', 'first-password-long', db);
    const again = await upsertSeedAccount('dev', 'seed-password-long', db);
    expect(again.id).toBe(first.id);
    expect(first.handle).toBe('dev');
    await upsertSeedAccount('admin', 'seed-password-long', db);
    const dev = await signIn(SEED_ACCOUNTS.dev.email);
    const admin = await signIn(SEED_ACCOUNTS.admin.email);
    expect((await api('GET', '/me', { cookie: dev })).body.scopes).toEqual(['read', 'trade']);
    expect((await api('GET', '/me', { cookie: admin })).body.scopes).toContain('admin');
  });

  it('cannot be signed up for: they are off the allowlist', async () => {
    expect((await api('POST', '/onboarding', { body: { email: SEED_ACCOUNTS.admin.email } })).status).toBe(422);
  });
});
