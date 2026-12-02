/**
 * Issue #276: admins invite single addresses, beside the domain allowlist, and set the institution the account
 * shows. Through the real endpoints, against a real Postgres. The test allowlist is example.org and ethz.ch, so
 * gmail.com is off it.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { user } from '@/db/auth-schema';
import { accounts, invites } from '@/db/schema';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { api, authCall, cookieFrom, personWithToken } from './api-client';
import { closePool, db, makeMarket, makeTrader, resetDatabase, STARTING_MICRO } from './helpers';

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
  process.env.STARTING_BALANCE_MICRO = STARTING_MICRO.toString();
}, 60_000);
afterAll(closePool);

const GUEST = 'ada@gmail.com';
const INSTITUTION = 'Independent researcher';

async function adminToken() {
  return (await personWithToken('root', ['read', 'trade', 'admin'])).token;
}

async function invite(token: string, body: Record<string, unknown> = {}) {
  return api('POST', '/admin/invites', { token, body: { email: GUEST, institution: INSTITUTION, ...body } });
}

function newestMail(to: string) {
  const mail = devOutbox().findLast((m) => m.to === to);
  if (!mail) throw new Error(`no mail to ${to}`);
  return mail;
}

const codeIn = (text: string) => /\b(\d{6})\b/.exec(text)![1];

/** Signs up `email` and confirms it by the mailed code: the session cookie. */
async function signUp(email: string) {
  const started = await api('POST', '/onboarding', { body: { email } });
  expect(started.status).toBe(202);
  const res = await authCall('POST', '/email-otp/verify-email', {
    body: { email, otp: codeIn(newestMail(email).text) },
  });
  expect(res.status).toBe(200);
  return cookieFrom(res);
}

async function accountOf(email: string) {
  const [row] = await db
    .select({ account: accounts })
    .from(accounts)
    .innerJoin(user, eq(user.id, accounts.userId))
    .where(eq(user.email, email));
  return row?.account ?? null;
}

describe('who may invite', () => {
  it('I276-AC1 an admin invites through the API; a trader gets 403, nobody 401', async () => {
    const trader = await personWithToken('trader');
    expect((await invite(trader.token)).status).toBe(403);
    expect((await api('GET', '/admin/invites', { token: trader.token })).status).toBe(403);
    expect((await api('POST', '/admin/invites', { body: { email: GUEST, institution: INSTITUTION } })).status).toBe(
      401,
    );

    const res = await invite(await adminToken(), { email: 'Ada@Gmail.com' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ email: GUEST, institution: INSTITUTION, state: 'open', invitedBy: 'root' });
    expect((await api('POST', `/admin/invites/${res.body.id}/revoke`, { token: trader.token })).status).toBe(403);
  });

  it('I276-AC1 refuses a +tag, an empty institution, an expiry in the past, and an address with an account', async () => {
    const token = await adminToken();
    expect((await invite(token, { email: 'ada+x@gmail.com' })).status).toBe(422);
    expect((await invite(token, { institution: '   ' })).status).toBe(400);
    expect((await invite(token, { expiresAt: new Date(Date.now() - 60_000).toISOString() })).status).toBe(422);

    await signUp('bob@ethz.ch');
    const taken = await invite(token, { email: 'bob@ethz.ch' });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('account_exists');
  });
});

describe('what an invite admits', () => {
  it('I276-AC2 an invited address off the allowlist signs up, shows the admin’s institution, and trades', async () => {
    expect((await api('POST', '/onboarding', { body: { email: GUEST } })).status).toBe(422);
    await invite(await adminToken());

    const cookie = await signUp(GUEST);
    const account = (await accountOf(GUEST))!;
    expect(account.institution).toBe(INSTITUTION);
    expect(account.balanceMicro).toBe(STARTING_MICRO);
    expect((await api('GET', '/me', { cookie })).body.institution).toBe(INSTITUTION);

    // Trades like any confirmed account.
    const creator = await makeTrader('creator');
    const market = await makeMarket(creator.id);
    const quote = await api('POST', `/markets/${market.marketId}/quote`, {
      body: { outcome: 'yes', sharesMicro: '10000000' },
    });
    const order = await api('POST', `/markets/${market.marketId}/orders`, {
      cookie,
      body: { outcome: 'yes', sharesMicro: '10000000', maxCostMicro: quote.body.costMicro, idempotencyKey: 'i1' },
    });
    expect(order.status).toBe(201);
  });

  it('I276-AC2 admits only its exact address: not with a +tag, not others on its domain', async () => {
    await invite(await adminToken());
    for (const email of ['ada+x@gmail.com', 'eve@gmail.com']) {
      const res = await api('POST', '/onboarding', { body: { email } });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('email_domain_not_allowed');
    }
    const link = await authCall('POST', '/sign-in/magic-link', { body: { email: 'eve@gmail.com', callbackURL: '/' } });
    expect(link.status).toBe(422);
    expect((await api('POST', '/agent/code', { body: { email: 'eve@gmail.com' } })).status).toBe(422);
  });

  it('I276-AC2 an invited address may also ask for a sign-in link and an agent code', async () => {
    await invite(await adminToken());
    const link = await authCall('POST', '/sign-in/magic-link', { body: { email: GUEST, callbackURL: '/' } });
    expect(link.status).toBe(200);
    expect((await api('POST', '/agent/code', { body: { email: GUEST } })).status).toBe(200);
  });

  it('I276-AC3 a revoked or expired invite admits nobody', async () => {
    const token = await adminToken();
    const made = await invite(token);
    const revoked = await api('POST', `/admin/invites/${made.body.id}/revoke`, { token });
    expect(revoked.status).toBe(200);
    expect(revoked.body.state).toBe('revoked');
    expect((await api('POST', '/onboarding', { body: { email: GUEST } })).status).toBe(422);

    // Inviting again renews it.
    expect((await invite(token)).body.state).toBe('open');
    expect((await api('POST', '/onboarding', { body: { email: GUEST } })).status).toBe(202);

    await db
      .update(invites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invites.email, GUEST));
    expect((await api('POST', '/onboarding', { body: { email: GUEST } })).status).toBe(422);
    expect((await api('GET', '/admin/invites?state=expired', { token })).body.items).toHaveLength(1);
  });

  it('I276-AC3 an account made with an invite keeps working after it expires, and can’t be revoked', async () => {
    const token = await adminToken();
    const made = await invite(token, { expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    await signUp(GUEST);
    await db
      .update(invites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invites.email, GUEST));

    const revoke = await api('POST', `/admin/invites/${made.body.id}/revoke`, { token });
    expect(revoke.status).toBe(409);
    expect(revoke.body.error.code).toBe('invite_used');
    const link = await authCall('POST', '/sign-in/magic-link', { body: { email: GUEST, callbackURL: '/' } });
    expect(link.status).toBe(200);
    const again = await invite(token);
    expect(again.status).toBe(409);
  });
});

describe('the invite mail and the record', () => {
  it('I276-AC4 mails the invited address a sign-up link that names its institution', async () => {
    await invite(await adminToken());
    const mail = newestMail(GUEST);
    expect(mail.subject).toBe('You are invited to qedmarket');
    expect(mail.text).toContain(INSTITUTION);
    expect(mail.text).toContain('http://test.local/sign-up');
  });

  it('I276-AC5 records who invited and who used it, and lists invites by state', async () => {
    const token = await adminToken();
    await invite(token);
    await invite(token, { email: 'eve@gmail.com', institution: 'Somewhere else' });
    const cookie = await signUp(GUEST);
    const handle = (await api('GET', '/me', { cookie })).body.handle;

    const all = await api('GET', '/admin/invites', { token });
    expect(all.status).toBe(200);
    expect(all.body.items.map((i: { email: string }) => i.email)).toEqual(['eve@gmail.com', GUEST]);
    const used = await api('GET', '/admin/invites?state=used', { token });
    expect(used.body.items).toEqual([
      expect.objectContaining({
        email: GUEST,
        state: 'used',
        invitedBy: 'root',
        usedBy: handle,
        usedAt: expect.any(String),
      }),
    ]);
    const open = await api('GET', '/admin/invites?state=open', { token });
    expect(open.body.items.map((i: { email: string }) => i.email)).toEqual(['eve@gmail.com']);
  });
});
