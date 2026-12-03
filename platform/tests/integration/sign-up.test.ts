/**
 * Every way in, through the real endpoints: email sign-up confirmed by code
 * or link, a sign-in link, a password, a reset, and an agent's code. Ported
 * from acceptodds' onboarding, magic-link and agent-code tests.
 */
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apikey, session, user } from '@/db/auth-schema';
import { accounts, agentCodes, agentLinks } from '@/db/schema';
import { hasAgentKey } from '@/server/agent-codes';
import { agentLink } from '@/server/agent-links';
import { mintToken } from '@/server/tokens';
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
      // I306-AC1: says how to apply for access instead (an admin can then invite the address).
      expect(res.body.error.message).toContain('hello@qedmarket.com');
    }
    expect(devOutbox()).toHaveLength(0);
  });

  it('F-001-AC1 F-001-AC24 mails a code and a scanner-safe link, and makes no account until confirmed', async () => {
    const res = await api('POST', '/onboarding', { body: { email: 'Ada@ethz.ch', next: '/markets/x' } });
    expect(res.status).toBe(202);
    const mail = newestMail('ada@ethz.ch');
    expect(mail.subject).toMatch(/^\d{6} is your qedmarket confirmation code$/);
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

  it('I48: a token name over 32 characters is a 400, not a 500', async () => {
    const cookie = await signedIn('ada@ethz.ch');
    const long = await api('POST', '/me/tokens', { cookie, body: { name: 'x'.repeat(33) } });
    expect([long.status, long.body.error.code]).toEqual([400, 'validation_error']);
    const longest = await api('POST', '/me/tokens', { cookie, body: { name: 'x'.repeat(32) } });
    expect(longest.status).toBe(201);
    expect(longest.body.record.name).toBe('x'.repeat(32));
  });

  it('F-002-AC6 the browser and all tokens of an account share one rate limit', async () => {
    const cookie = await signedIn('ada@ethz.ch');
    const cookieOfBob = await signedIn('bob@ethz.ch', 'Bob');
    const [ada] = await db
      .select({ account: accounts })
      .from(accounts)
      .innerJoin(user, eq(user.id, accounts.userId))
      .where(eq(user.email, 'ada@ethz.ch'));
    const tokens = [
      (await mintToken({ account: ada.account, name: 'one', scopes: ['read', 'trade'] })).token,
      (await mintToken({ account: ada.account, name: 'two', scopes: ['read', 'trade'] })).token,
    ];
    const saved = { burst: process.env.API_RATE_LIMIT_BURST, perSecond: process.env.API_RATE_LIMIT_PER_SECOND };
    // A fresh, small bucket: the keys are new, so it starts full at this size.
    process.env.API_RATE_LIMIT_BURST = '4';
    process.env.API_RATE_LIMIT_PER_SECOND = '0.01';
    try {
      await db.execute(sql`delete from rate_limit_buckets`);
      for (const credential of [{ token: tokens[0] }, { token: tokens[1] }, { cookie }, { token: tokens[0] }]) {
        expect((await api('GET', '/me', credential)).status).toBe(200);
      }
      for (const credential of [{ token: tokens[1] }, { cookie }, { token: tokens[0] }]) {
        const limited = await api('GET', '/me', credential);
        expect(limited.status).toBe(429);
        expect(limited.body.error.code).toBe('rate_limited');
        expect(limited.body.error.details.retryAfterSeconds).toBeGreaterThan(0);
        expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
      }
      // Another account has its own bucket.
      expect((await api('GET', '/me', { cookie: cookieOfBob })).status).toBe(200);
    } finally {
      for (const [name, value] of [
        ['API_RATE_LIMIT_BURST', saved.burst],
        ['API_RATE_LIMIT_PER_SECOND', saved.perSecond],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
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
    expect(mail.subject).toBe('Choose your qedmarket password');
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

/** A confirmed, named person's session cookie, as after email sign-up and `/verify-email`. */
async function signedIn(email: string, name = 'Ada Lovelace') {
  await api('POST', '/onboarding', { body: { email } });
  const confirmed = await authCall('POST', '/email-otp/verify-email', {
    body: { email, otp: codeIn(newestMail(email).text) },
  });
  const cookie = cookieFrom(confirmed);
  await db.update(user).set({ name }).where(eq(user.email, email));
  return cookie;
}

const agentCodeIn = (text: string) => /\b([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})\b/.exec(text)![1];

describe('agent codes', () => {
  it('F-001-AC20 make an account for a new address, and trade the mailed code alone for a token, once', async () => {
    expect((await api('POST', '/agent/code', { body: { email: 'ada@gmail.com' } })).status).toBe(422);
    expect((await api('POST', '/agent/code', { body: { email: 'ada@ethz.ch' } })).status).toBe(200);
    const mail = newestMail('ada@ethz.ch');
    expect(mail.subject).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4} is your qedmarket agent code$/);
    const code = agentCodeIn(mail.text);

    const wrong = await api('POST', '/agent/token', { body: { code: '0000-0000-0000' } });
    expect(wrong.body.error.code).toBe('invalid_code');

    // Dashes, spaces and case don't matter.
    const res = await api('POST', '/agent/token', { body: { code: ` ${code.replaceAll('-', ' ').toLowerCase()} ` } });
    expect(res.status).toBe(201);
    expect(res.body.token).toMatch(/^px_live_/);
    expect(res.body.record.name).toBe('ai-agent');
    expect(res.body.record.scopes).toEqual(['read', 'trade']);
    const me = await api('GET', '/me', { token: res.body.token });
    expect(me.body.institution).toBe('ETH Zurich');
    expect(me.body.balanceMicro).toBe(STARTING_MICRO.toString());

    expect((await api('POST', '/agent/token', { body: { code } })).status).toBe(422);
    expect(await db.select().from(agentCodes)).toHaveLength(0);
  });

  it('names the key after the agent, and still counts it as an agent key', async () => {
    await api('POST', '/agent/code', { body: { email: 'ada@ethz.ch' } });
    const code = agentCodeIn(newestMail('ada@ethz.ch').text);
    const res = await api('POST', '/agent/token', { body: { code, agent: '  Codex\n CLI ' } });
    expect(res.status).toBe(201);
    expect(res.body.record.name).toBe('Codex CLI');
    const [account] = await db.select().from(accounts);
    expect(await hasAgentKey(account, db)).toBe(true);
    // A key the person made themselves is not one.
    await db.delete(apikey);
    await mintToken({ account, name: 'my script', scopes: ['read'] });
    expect(await hasAgentKey(account, db)).toBe(false);
  });

  it('F-001-AC20 a mailed code also signs the person in on the site, with a link for the agent to open, once', async () => {
    await api('POST', '/agent/code', { body: { email: 'ada@ethz.ch' } });
    const mails = devOutbox().length;
    const res = await api('POST', '/agent/token', { body: { code: agentCodeIn(newestMail('ada@ethz.ch').text) } });
    expect(res.status).toBe(201);
    // Handed to the agent, never mailed.
    expect(devOutbox()).toHaveLength(mails);
    const link = new URL(res.body.signInUrl);
    expect(link.pathname).toBe('/sign-in/link');

    const { cookie, location } = await openLink(link.toString());
    expect(cookie).toContain('session_token');
    expect(location?.pathname).toBe('/verify-email');
    const me = await api('GET', '/me', { cookie });
    expect(me.body.id).toBe((await api('GET', '/me', { token: res.body.token })).body.id);

    // Used once.
    expect((await openLink(link.toString())).cookie).toBe('');
  });

  it('F-001-AC20 refuses a code given with another address, without using it up', async () => {
    await api('POST', '/agent/code', { body: { email: 'ada@ethz.ch' } });
    const code = agentCodeIn(newestMail('ada@ethz.ch').text);
    const other = await api('POST', '/agent/token', { body: { email: 'bob@ethz.ch', code } });
    expect(other.body.error.code).toBe('invalid_code');
    const right = await api('POST', '/agent/token', { body: { email: 'Ada@ethz.ch', code } });
    expect(right.status).toBe(201);
  });

  it('F-001-AC20 limits tries per client, right or wrong', async () => {
    const headers = { 'cf-connecting-ip': '203.0.113.7' };
    for (let i = 0; i < 20; i += 1) {
      const res = await api('POST', '/agent/token', { body: { code: '0000-0000-0000' }, headers });
      expect(res.body.error.code).toBe('invalid_code');
    }
    const limited = await api('POST', '/agent/token', { body: { code: '0000-0000-0000' }, headers });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('rate_limited');
  });

  it('F-001-AC21 give a signed-in person a code for their agent, by session only', async () => {
    const cookie = await signedIn('ada@ethz.ch');
    const issued = await api('POST', '/me/agent-code', { cookie });
    expect(issued.status).toBe(201);
    expect(issued.body.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    const redeemed = await api('POST', '/agent/token', { body: { code: issued.body.code } });
    expect(redeemed.status).toBe(201);
    // The person is signed in already, and a code in a chat log opens no browser session.
    expect(redeemed.body.signInUrl).toBeUndefined();
    const byToken = await api('POST', '/me/agent-code', { token: redeemed.body.token });
    expect(byToken.body.error.code).toBe('session_required');
  });
});

describe('agent sign-in through the browser', () => {
  // The agent's address; the person's browser is on it unless a test says otherwise.
  const home = { 'cf-connecting-ip': '198.51.100.20' };
  const away = { 'cf-connecting-ip': '203.0.113.99' };
  async function start(agent = 'Claude Code', headers: Record<string, string> = home) {
    const res = await api('POST', '/agent/link', { body: { agent }, headers });
    expect(res.status).toBe(201);
    const url = new URL(res.body.url);
    expect(url.pathname).toMatch(/^\/agent\/connect\/[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(res.body.code).toMatch(/^[0-9A-Z]{3}-[0-9A-Z]{3}$/);
    return { id: url.pathname.split('/').pop()!, secret: res.body.secret as string, code: res.body.code as string };
  }
  const poll = (secret: string) => api('POST', '/agent/link/token', { body: { secret } });
  const keys = async () => (await db.select().from(apikey)).length;
  const otherThan = (code: string) => (code === 'AAA-AAA' ? 'BBB-BBB' : 'AAA-AAA');

  it('F-191-AC3 gives the agent a read + trade token once the signed-in person approves with its code, once', async () => {
    const { id, secret, code } = await start();
    const link = await agentLink(id);
    expect(link).toMatchObject({ agent: 'Claude Code', approved: false });

    const pending = await poll(secret);
    expect(pending.status).toBe(202);
    expect(pending.body.status).toBe('pending');

    const cookie = await signedIn('ada@ethz.ch');
    expect(
      (await api('POST', '/agent/link/answer', { cookie, body: { id, approve: true, code }, headers: home })).status,
    ).toBe(204);
    // A second answer, or one for an approved link, finds it closed.
    const again = await api('POST', '/agent/link/answer', {
      cookie,
      body: { id, approve: true, code },
      headers: home,
    });
    expect(again.body.error.code).toBe('link_closed');

    const res = await poll(secret);
    expect(res.status).toBe(201);
    expect(res.body.token).toMatch(/^px_live_/);
    // Named after what the agent said it is.
    expect(res.body.record.name).toBe('Claude Code');
    expect(res.body.record.scopes).toEqual(['read', 'trade']);
    expect((await api('GET', '/me', { token: res.body.token })).body.institution).toBe('ETH Zurich');

    expect((await poll(secret)).body.error.code).toBe('link_closed');
    expect(await db.select().from(agentLinks)).toHaveLength(0);
  });

  it('F-191-AC1 asks for the code from the agent’s own IPv4 address', async () => {
    const { id, secret, code } = await start();
    const cookie = await signedIn('ada@ethz.ch');
    const noCode = await api('POST', '/agent/link/answer', { cookie, body: { id, approve: true }, headers: home });
    expect(noCode.status).toBe(422);
    expect(noCode.body.error.code).toBe('invalid_code');
    expect((await poll(secret)).status).toBe(202);
    expect(
      (await api('POST', '/agent/link/answer', { cookie, body: { id, approve: true, code }, headers: home })).status,
    ).toBe(204);
    expect((await poll(secret)).status).toBe(201);
  });

  it('F-191-AC1 asks for the code from the agent’s own IPv6 /64, and when either address is unknown', async () => {
    const cookie = await signedIn('ada@ethz.ch');
    const v6 = await start('Claude Code', { 'cf-connecting-ip': '2001:db8:0:1::5' });
    const sameV6 = await api('POST', '/agent/link/answer', {
      cookie,
      body: { id: v6.id, approve: true },
      headers: { 'cf-connecting-ip': '2001:db8:0:1::6' },
    });
    expect(sameV6.body.error.code).toBe('invalid_code');

    const res = await api('POST', '/agent/link', { body: {} });
    const id = new URL(res.body.url).pathname.split('/').pop()!;
    const noCode = await api('POST', '/agent/link/answer', { cookie, body: { id, approve: true } });
    expect(noCode.body.error.code).toBe('invalid_code');
    const coded = await api('POST', '/agent/link/answer', { cookie, body: { id, approve: true, code: res.body.code } });
    expect(coded.status).toBe(204);
  });

  it('F-191-AC2 approves nothing and grants no key on a missing or wrong code, from any address', async () => {
    const { id, secret, code } = await start();
    const cookie = await signedIn('ada@ethz.ch');
    const before = await keys();
    const answer = (body: Record<string, unknown>, headers = away) =>
      api('POST', '/agent/link/answer', { cookie, body: { id, approve: true, ...body }, headers });

    const bare = await answer({});
    expect(bare.status).toBe(422);
    expect(bare.body.error.code).toBe('invalid_code');
    const wrong = await answer({ code: otherThan(code) }, home);
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.details.triesLeft).toBe(3);
    expect((await poll(secret)).status).toBe(202);
    expect(await agentLink(id)).toMatchObject({ approved: false });
    expect(await keys()).toBe(before);

    // Typed any way: lower case, without the dash.
    expect((await answer({ code: code.toLowerCase().replace('-', '') })).status).toBe(204);
    expect((await poll(secret)).status).toBe(201);
  });

  it('F-191-AC2 ends the link at the fifth wrong code, with no key', async () => {
    const { id, secret, code } = await start();
    const cookie = await signedIn('ada@ethz.ch');
    const before = await keys();
    const bad = otherThan(code);
    for (let left = 4; left > 0; left -= 1) {
      const res = await api('POST', '/agent/link/answer', {
        cookie,
        body: { id, approve: true, code: bad },
        headers: away,
      });
      expect(res.body.error.details.triesLeft).toBe(left);
    }
    const last = await api('POST', '/agent/link/answer', {
      cookie,
      body: { id, approve: true, code: bad },
      headers: away,
    });
    expect(last.body.error.code).toBe('link_closed');
    const right = await api('POST', '/agent/link/answer', { cookie, body: { id, approve: true, code }, headers: away });
    expect(right.body.error.code).toBe('link_closed');
    expect((await poll(secret)).body.error.code).toBe('link_closed');
    expect(await keys()).toBe(before);
  });

  it('ends the link when the person declines, from anywhere and without the code', async () => {
    const { id, secret } = await start();
    const cookie = await signedIn('ada@ethz.ch');
    expect(
      (await api('POST', '/agent/link/answer', { cookie, body: { id, approve: false }, headers: away })).status,
    ).toBe(204);
    const res = await poll(secret);
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('link_closed');
  });

  it('takes an answer by session only, never with a token', async () => {
    const { id } = await start();
    const cookie = await signedIn('ada@ethz.ch');
    const { body } = await api('POST', '/me/tokens', { cookie, body: { name: 'mine' } });
    const byToken = await api('POST', '/agent/link/answer', { token: body.token, body: { id, approve: true } });
    expect(byToken.body.error.code).toBe('session_required');
    const anonymous = await api('POST', '/agent/link/answer', { body: { id, approve: true } });
    expect(anonymous.status).toBe(401);
  });

  it('refuses a wrong secret, and a link past its 15 minutes', async () => {
    expect((await poll('pxl_not-a-secret')).body.error.code).toBe('link_closed');
    const { id, secret } = await start();
    await db
      .update(agentLinks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(agentLinks.id, id.replace('-', '')));
    expect(await agentLink(id)).toBeNull();
    expect((await poll(secret)).body.error.code).toBe('link_closed');
    const cookie = await signedIn('ada@ethz.ch');
    const late = await api('POST', '/agent/link/answer', { cookie, body: { id, approve: true }, headers: home });
    expect(late.body.error.code).toBe('link_closed');
  });
});

describe("the seed's accounts", () => {
  async function signIn(email: string) {
    const res = await authCall('POST', '/sign-in/email', { body: { email, password: 'seed-password-long' } });
    expect(res.status).toBe(200);
    return cookieFrom(res);
  }

  it('sign in with a password like anyone, and the admin is one through its account (is_admin)', async () => {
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
