/**
 * Transfers are paused (issue #285): with `TRANSFERS_ENABLED` off, as it ships,
 * no path sends money to another trader. `POST /me/transfers` refuses with
 * `403 transfers_paused` from an agent's key and from a browser session alike,
 * and `sendTransfer` refuses when called directly; nothing is written. Past
 * transfers still list, so balances still add up.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prerender } from 'react-dom/static';
import type { ReactNode } from 'react';
import { eq, sql } from 'drizzle-orm';
import { accounts, ledgerEntries, transfers } from '@/db/schema';
import { createAccount } from '@/server/accounts';
import { credit } from '@/server/ledger';
import { sendTransfer } from '@/server/transfers';
import { clearDevOutbox, devOutbox } from '@/server/mail';
import { TRANSFERS_ENABLED } from '@/lib/transfer-limits';
import { api, authCall, cookieFrom, personWithToken } from './api-client';
import { balanceOf, closePool, db, resetDatabase, STARTING_MICRO, totalBalance } from './helpers';

// The pages read their viewer from the request; here it is whoever `viewer` names.
let viewer: { account: typeof accounts.$inferSelect; isAdmin: boolean } | null = null;
// Signed in: a session cookie, which the portfolio checks for before it streams (#289).
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [{ name: 'better-auth.session_token', value: 'x' }] }),
}));

/** The page once every boundary has resolved, as the browser ends up with it (#289). */
async function streamed(node: ReactNode): Promise<string> {
  const { prelude } = await prerender(node);
  return (await new Response(prelude).text()).replaceAll('<!-- -->', '');
}
vi.mock('@/server/auth', async (actual) => ({
  ...(await actual<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => viewer,
}));
vi.mock('next/navigation', async (actual) => ({
  ...(await actual<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh() {}, push() {} }),
}));

beforeEach(async () => {
  await resetDatabase();
  clearDevOutbox();
  process.env.STARTING_BALANCE_MICRO = STARTING_MICRO.toString();
}, 60_000);

afterAll(closePool);

const $ = (units: number) => BigInt(units) * 1_000_000n;

/** Earnings, not a grant, so that a transfer would otherwise be allowed. */
async function earn(accountId: string, micro: bigint) {
  const bank = await createAccount({ handle: 'bank', displayName: 'Bank', grantMicro: micro }, db);
  await db.update(accounts).set({ isHouse: true }).where(eq(accounts.id, bank.id));
  await db.transaction(async (tx) => {
    await credit(tx, bank.id, -micro, 'settlement');
    await credit(tx, accountId, micro, 'settlement');
  });
}

const count = async (table: typeof transfers | typeof ledgerEntries, where = sql`true`) =>
  Number(
    (
      await db
        .select({ n: sql<number>`count(*)::int` })
        .from(table)
        .where(where)
    )[0].n,
  );

/** A browser session, as the site's own forms send with: a confirmed sign-up by the mailed code. */
async function browserSession(email: string): Promise<string> {
  await api('POST', '/onboarding', { body: { email } });
  const mail = devOutbox().findLast((m) => m.to === email);
  const otp = /\b(\d{6})\b/.exec(mail!.text)![1];
  const res = await authCall('POST', '/email-otp/verify-email', { body: { email, otp } });
  expect(res.status).toBe(200);
  return cookieFrom(res);
}

describe('transfers are paused (issue #285)', () => {
  it('I285: ships off', () => {
    expect(TRANSFERS_ENABLED).toBe(false);
  });

  it('I285: POST /me/transfers refuses an agent key with 403 transfers_paused, and writes nothing', async () => {
    const alice = await personWithToken('alice');
    await personWithToken('bob');
    await earn(alice.account.id, $(100));
    const before = await balanceOf(alice.account.id);
    const transferRows = await count(ledgerEntries, eq(ledgerEntries.reason, 'transfer'));
    const supply = await totalBalance();

    const res = await api('POST', '/me/transfers', {
      token: alice.token,
      body: { to: 'bob', amountMicro: $(10).toString(), idempotencyKey: 'k1' },
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'transfers_paused', message: 'Transfers are paused' });

    expect(await count(transfers)).toBe(0);
    expect(await count(ledgerEntries, eq(ledgerEntries.reason, 'transfer'))).toBe(transferRows);
    expect(await balanceOf(alice.account.id)).toBe(before);
    expect(await totalBalance()).toBe(supply);
  });

  it('I285: refuses a browser session too: the send form has no way around it', async () => {
    const cookie = await browserSession('ada@ethz.ch');
    await personWithToken('bob');
    const res = await api('POST', '/me/transfers', { cookie, body: { to: 'bob', amountMicro: $(1).toString() } });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('transfers_paused');
    expect(await count(transfers)).toBe(0);
  });

  it('I285: sendTransfer itself refuses, for any caller on the server', async () => {
    const alice = await personWithToken('alice');
    await personWithToken('bob');
    await earn(alice.account.id, $(100));
    await expect(
      sendTransfer({ fromAccountId: alice.account.id, to: 'bob', amountMicro: $(5) }, db),
    ).rejects.toMatchObject({ status: 403, code: 'transfers_paused' });
    expect(await count(transfers)).toBe(0);
  });

  it('I285: a retry with the key of a transfer sent before the pause gets that transfer, not a refusal', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await earn(alice.account.id, $(100));
    await db.transaction(async (tx) => {
      const [t] = await tx
        .insert(transfers)
        .values({
          fromAccountId: alice.account.id,
          toAccountId: bob.account.id,
          amountMicro: $(3),
          note: null,
          idempotencyKey: 'k-before',
        })
        .returning();
      await credit(tx, alice.account.id, -$(3), 'transfer', { transferId: t.id });
      await credit(tx, bob.account.id, $(3), 'transfer', { transferId: t.id });
    });

    const retry = await api('POST', '/me/transfers', {
      token: alice.token,
      body: { to: 'bob', amountMicro: $(3).toString(), idempotencyKey: 'k-before' },
    });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ direction: 'sent', amountMicro: $(3).toString() });
    expect(await count(transfers)).toBe(1);

    // A new key is a new transfer: refused.
    const fresh = await api('POST', '/me/transfers', {
      token: alice.token,
      body: { to: 'bob', amountMicro: $(3).toString(), idempotencyKey: 'k-after' },
    });
    expect([fresh.status, fresh.body.error.code]).toEqual([403, 'transfers_paused']);
    expect(await count(transfers)).toBe(1);
  });

  it('I285: GET /me says nothing can be sent, even with earnings', async () => {
    const alice = await personWithToken('alice');
    await earn(alice.account.id, $(100));
    const me = await api('GET', '/me', { token: alice.token });
    expect(me.status).toBe(200);
    expect(me.body.sendableMicro).toBe('0');
  });

  it('I285: past transfers still list on GET /me/transfers', async () => {
    const alice = await personWithToken('alice');
    const bob = await personWithToken('bob');
    await earn(alice.account.id, $(100));
    // A transfer made before the pause, as `sendTransfer` wrote it.
    await db.transaction(async (tx) => {
      const [t] = await tx
        .insert(transfers)
        .values({ fromAccountId: alice.account.id, toAccountId: bob.account.id, amountMicro: $(7), note: 'before' })
        .returning();
      await credit(tx, alice.account.id, -$(7), 'transfer', { transferId: t.id });
      await credit(tx, bob.account.id, $(7), 'transfer', { transferId: t.id });
    });

    const mine = await api('GET', '/me/transfers', { token: bob.token });
    expect(mine.status).toBe(200);
    expect(mine.body.items).toEqual([
      expect.objectContaining({ direction: 'received', amountMicro: $(7).toString(), note: 'before' }),
    ]);
    expect(await balanceOf(bob.account.id)).toBe(STARTING_MICRO + $(7));

    // The portfolio lists it too, but offers no way to send.
    const { default: PortfolioPage } = await import('@/app/portfolio/page');
    viewer = { account: (await db.select().from(accounts).where(eq(accounts.id, bob.account.id)))[0], isAdmin: false };
    const portfolio = await streamed(await PortfolioPage({ searchParams: Promise.resolve({}) }));
    expect(portfolio).toContain('Transfers');
    expect(portfolio).toContain('before');
    expect(portfolio).toContain('Transfers are paused');
    expect(portfolio).not.toContain('You can send up to');
    expect(portfolio).not.toContain('placeholder="a handle or a name"');
  });

  it('I285: a profile offers no send form to a signed-in viewer', async () => {
    const alice = await personWithToken('alice');
    await personWithToken('bob');
    await earn(alice.account.id, $(100));
    const { default: ProfilePage } = await import('@/app/u/[handle]/page');
    viewer = {
      account: (await db.select().from(accounts).where(eq(accounts.id, alice.account.id)))[0],
      isAdmin: false,
    };
    const profile = await streamed(
      await ProfilePage({ params: Promise.resolve({ handle: 'bob' }), searchParams: Promise.resolve({}) }),
    );
    expect(profile).toContain('@bob');
    expect(profile).not.toContain('Send $𝕚 to @bob');
    expect(profile).not.toContain('You can send up to');
  });
});
