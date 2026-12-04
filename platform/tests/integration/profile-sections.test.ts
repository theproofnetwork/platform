/**
 * Issue #389: the profile page in three groups: who (name, handle, institution, links), what they did (markets they
 * hold, then comments), then the rest folded (resolved positions, sending money, the admin's ban). Rendered as the
 * browser ends up with it, against a real Postgres.
 */
import { eq } from 'drizzle-orm';
import { prerender } from 'react-dom/static';
import { type ReactNode } from 'react';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, prefetch() {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error('not found');
  },
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
// Transfers ship paused (#285); the fold's "send money" is looked at with them on.
vi.mock('@/lib/transfer-limits', async (original) => ({
  ...(await original<typeof import('@/lib/transfer-limits')>()),
  TRANSFERS_ENABLED: true,
}));
const page = vi.hoisted(() => ({ viewer: null as unknown }));
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => page.viewer,
}));

import ProfilePage from '@/app/u/[handle]/page';
import { MARKETS_SHOWN } from '@/app/u/[handle]/Positions';
import { accounts } from '@/db/schema';
import { resolve } from '@/server/engine';
import { api, personWithToken } from './api-client';
import { closePool, db, makeMarket, resetDatabase } from './helpers';

type Person = Awaited<ReturnType<typeof personWithToken>>;
let bob: Person;
let alice: Person;
let admin: Person;

beforeEach(async () => {
  await resetDatabase();
  page.viewer = null;
  bob = await personWithToken('bob');
  alice = await personWithToken('alice');
  admin = await personWithToken('root');
  await db.update(accounts).set({ isAdmin: true }).where(eq(accounts.id, admin.account.id));
}, 60_000);

afterAll(closePool);

const viewerOf = (p: Person, isAdmin = false) => ({
  account: { ...p.account, isAdmin },
  email: `${p.account.handle}@example.org`,
  isAdmin,
  needsName: false,
});

/** The page with every boundary resolved, as text; the markup comments React puts between texts removed. */
async function render(handle: string, cursor?: string): Promise<string> {
  const node: ReactNode = await ProfilePage({
    params: Promise.resolve({ handle }),
    searchParams: Promise.resolve(cursor ? { cursor } : {}),
  });
  const { prelude } = await prerender(node);
  return (await new Response(prelude).text()).replaceAll('<!-- -->', '');
}

/** The needles' places in the page, each after the one before it. */
function inOrder(html: string, needles: string[]) {
  const at = needles.map((n) => html.indexOf(n));
  expect(at.map((i, k) => [needles[k], i >= 0])).toEqual(needles.map((n) => [n, true]));
  expect(at).toEqual([...at].sort((a, b) => a - b));
}

async function buy(token: string, marketId: string, outcome: 'yes' | 'no', sharesMicro: string) {
  expect(
    (
      await api('POST', `/markets/${marketId}/orders`, {
        token,
        body: { outcome, sharesMicro, maxCostMicro: '1000000000' },
      })
    ).status,
  ).toBe(201);
}

/** Bob: an institution, a link, an open position, a resolved one and a comment. */
async function fillBob() {
  await db
    .update(accounts)
    .set({ institution: 'ETH Zurich', showInstitution: true })
    .where(eq(accounts.id, bob.account.id));
  expect((await api('PATCH', '/me', { token: bob.token, body: { links: { github: 'octocat' } } })).status).toBe(200);
  const open = await makeMarket(alice.account.id, 'twin', 'Twin primes');
  const done = await makeMarket(alice.account.id, 'done', 'Done one');
  await buy(bob.token, open.marketId, 'yes', '12000000');
  await buy(bob.token, done.marketId, 'no', '7000000');
  await resolve(done.marketId, 'no', null, db);
  const problemId = (await api('GET', `/markets/${open.marketId}`)).body.problem.id;
  expect(
    (await api('POST', `/problems/${problemId}/comments`, { token: bob.token, body: { body: 'a thought' } })).status,
  ).toBe(201);
}

describe('F-389: the profile page in groups', () => {
  it('F-389-AC1: who, then their markets, then their comments, then the folded rest', async () => {
    await fillBob();
    page.viewer = viewerOf(alice);
    const html = await render('bob');
    inOrder(html, [
      '<h1',
      '@bob',
      'ETH Zurich',
      'data-profile-links',
      'id="markets"',
      'Twin primes',
      'Comments',
      'a thought',
      'data-profile-more',
      'id="resolved"',
      'Done one',
    ]);
    // The closed fold says what is in it, in words.
    expect(html).toMatch(/More[^<]*<span[^>]*>· resolved markets, send money<\/span>/);
    // The institution opens its board.
    expect(html).toContain('href="/ranking?institution=ETH+Zurich"');
  });

  it('F-389-AC2: what repeats or has no use on a first look is gone: no comment count in the header, no price or worth', async () => {
    await fillBob();
    const html = await render('bob');
    // The count belongs to the comments heading (one comment): not "1 comment" under the name as well.
    expect(html).not.toMatch(/1 comments?\b/);
    expect(html).not.toMatch(/\bat \d+(\.\d+)?%/);
    expect(html).not.toContain('Shares × price');
    // Nothing submitted yet: no "0 proofs submitted".
    expect(html).not.toMatch(/proofs? submitted/);
  });

  it('F-389-AC3: a profile with nothing to show is the name and the empty comments, with no empty section or fold', async () => {
    // Every signed-up account has the institution of its address; one without has no line for it.
    await db.update(accounts).set({ institution: null }).where(eq(accounts.id, bob.account.id));
    const html = await render('bob');
    expect(html).toContain('@bob');
    expect(html).toContain('No comments yet.');
    expect(html).not.toContain('id="markets"');
    expect(html).not.toContain('id="resolved"');
    expect(html).not.toContain('data-profile-more');
    expect(html).not.toContain('data-profile-institution');
    expect(html).not.toContain('data-profile-links');
  });

  it('F-389-AC4: the folded rest: send money for another trader, the ban for an admin, neither on one’s own', async () => {
    page.viewer = viewerOf(alice);
    const other = await render('bob');
    inOrder(other, ['Comments', 'data-profile-more', 'Send']);
    expect(other).toContain('· send money<');
    expect(other).not.toContain('aria-label="Admin"');

    page.viewer = viewerOf(admin, true);
    const asAdmin = await render('bob');
    inOrder(asAdmin, ['Comments', 'data-profile-more', 'aria-label="Admin"']);
    expect(asAdmin).toContain('· send money, admin<');

    // Their own page: nothing to send, nobody to ban, and nothing resolved: no fold.
    page.viewer = viewerOf(bob);
    expect(await render('bob')).not.toContain('data-profile-more');
    page.viewer = viewerOf(admin, true);
    expect(await render('root')).not.toContain('data-profile-more');

    // Later pages of comments are for reading back: no positions, no send form, only the admin's ban.
    await fillBob();
    page.viewer = viewerOf(alice);
    expect(await render('bob', 'x')).not.toContain('data-profile-more');
    page.viewer = viewerOf(admin, true);
    const later = await render('bob', 'x');
    expect(later).toContain('aria-label="Admin"');
    expect(later).not.toContain('id="resolved"');
    expect(later).not.toContain('id="markets"');
  });

  it('F-389-AC6: a busy trader shows the first few problems as Markets, and the rest in the fold, not before the comments', async () => {
    const total = MARKETS_SHOWN + 2;
    for (let i = 1; i <= total; i++) {
      const m = await makeMarket(alice.account.id, `p${i}`, `Problem number ${i}`);
      await buy(bob.token, m.marketId, 'yes', '1000000');
    }
    page.viewer = viewerOf(alice);
    const html = await render('bob');
    const shown = html.slice(html.indexOf('id="markets"'), html.indexOf('Comments'));
    for (let i = 1; i <= total; i++) expect(shown.includes(`Problem number ${i}<`)).toBe(i <= MARKETS_SHOWN);
    const fold = html.slice(html.indexOf('data-profile-more'));
    inOrder(fold, [
      '· more markets',
      'id="more-markets"',
      `Problem number ${MARKETS_SHOWN + 1}<`,
      `Problem number ${total}<`,
    ]);
    expect(fold).not.toContain(`Problem number ${MARKETS_SHOWN}<`);
  });

  it('F-389-AC5: nothing private: no institution the person hid, no balance, no email, no trade or market counts', async () => {
    await fillBob();
    await db.update(accounts).set({ showInstitution: false }).where(eq(accounts.id, bob.account.id));
    for (const viewer of [null, viewerOf(alice), viewerOf(admin, true)]) {
      page.viewer = viewer;
      const html = await render('bob');
      expect(html).not.toContain('ETH Zurich');
      expect(html).not.toContain('data-profile-institution');
      expect(html).not.toContain('bob@example.org');
      // The admin's ban dialog says what a ban leaves of an account's balance: words, not a figure.
      if (!viewer || !viewer.isAdmin) expect(html).not.toMatch(/balance/i);
      expect(html).not.toMatch(/\b\d[\d,]* (trades?|orders?|markets?|positions?)\b/i);
    }
    // And the API's profile stays as it was: no institution field.
    expect(Object.keys((await api('GET', '/accounts/bob')).body)).not.toContain('institution');
  });
});
