/**
 * Issue #371: links on a profile (GitHub, ORCID, X, Bluesky, Mastodon, LinkedIn, a website). Set through
 * `PATCH /me`, checked by site, shown on the public profile as not verified, and removed in one place. Against a
 * real Postgres.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accountLinks } from '@/db/schema';
import { clearProfileLinks, listProfileLinks, setProfileLinks } from '@/server/profile-links';
import { api, personWithToken } from './api-client';
import { closePool, db, resetDatabase } from './helpers';

let alice: Awaited<ReturnType<typeof personWithToken>>;
let bob: Awaited<ReturnType<typeof personWithToken>>;

beforeEach(async () => {
  await resetDatabase();
  alice = await personWithToken('alice');
  bob = await personWithToken('bob');
}, 60_000);

afterAll(closePool);

const set = (links: Record<string, string | null | undefined>, who = alice) =>
  api('PATCH', '/me', { token: who.token, body: { links } });

describe('F-371: links on the profile', () => {
  it('F-371-AC1: a new account has none, on /me and on its profile', async () => {
    expect((await api('GET', '/me', { token: alice.token })).body.links).toEqual([]);
    expect((await api('GET', '/accounts/alice')).body.links).toEqual([]);
  });

  it('F-371-AC2: set through PATCH /me, built from the handle, and public on the profile as not verified', async () => {
    const res = await set({
      website: ' https://Example.org/me ',
      github: '@octocat',
      orcid: '0000-0002-1694-233x',
      mastodon: 'Alice@Mastodon.Social',
    });
    expect(res.status).toBe(200);
    const expected = [
      { kind: 'github', value: 'octocat', url: 'https://github.com/octocat', verifiedAt: null },
      {
        kind: 'orcid',
        value: '0000-0002-1694-233X',
        url: 'https://orcid.org/0000-0002-1694-233X',
        verifiedAt: null,
      },
      {
        kind: 'mastodon',
        value: 'Alice@mastodon.social',
        url: 'https://mastodon.social/@Alice',
        verifiedAt: null,
      },
      { kind: 'website', value: 'https://example.org/me', url: 'https://example.org/me', verifiedAt: null },
    ];
    // In the order of the sites, whatever order they were sent in.
    expect(res.body.links).toEqual(expected);
    expect((await api('GET', '/me', { token: alice.token })).body.links).toEqual(expected);
    // Public: no token needed, and another account sees the same.
    expect((await api('GET', '/accounts/alice')).body.links).toEqual(expected);
    expect((await api('GET', '/accounts/alice', { token: bob.token })).body.links).toEqual(expected);
    // Only the person's own.
    expect((await api('GET', '/accounts/bob')).body.links).toEqual([]);
  });

  it('F-371-AC3: a site left out keeps its link; null or an empty text removes it; a new value replaces it', async () => {
    await set({ github: 'octocat', x: 'jack', linkedin: 'alice-example' });
    const kept = await set({ x: 'jack2' });
    expect(kept.body.links.map((l: { kind: string; value: string }) => [l.kind, l.value])).toEqual([
      ['github', 'octocat'],
      ['x', 'jack2'],
      ['linkedin', 'alice-example'],
    ]);
    const removed = await set({ github: null, linkedin: '   ' });
    expect(removed.body.links.map((l: { kind: string }) => l.kind)).toEqual(['x']);
    // Other settings are untouched.
    expect((await api('PATCH', '/me', { token: alice.token, body: { proLayout: true } })).body.links).toHaveLength(1);
    expect((await api('PATCH', '/me', { token: alice.token, body: { links: {} } })).body.links).toHaveLength(1);
    expect((await set({ x: null })).body.links).toEqual([]);
  });

  it('F-371-AC4: a link that fails its site’s check is refused with the reason, and nothing changes', async () => {
    await set({ github: 'octocat' });
    for (const links of [
      { github: 'https://github.com/octocat' },
      { x: 'a'.repeat(16) },
      { orcid: '0000-0002-1825-0098' },
      { website: 'javascript:alert(1)' },
      { website: 'http://example.org' },
      { website: 'https://user:pass@example.org' },
      { website: 'https://127.0.0.1/' },
      { mastodon: 'alice' },
      { bluesky: 'alice.local' },
      { linkedin: 'https://www.linkedin.com/in/alice' },
      { github: 'octo\u202ecat' },
    ]) {
      const res = await set(links);
      expect(res.status, JSON.stringify(links)).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    }
    const refused = await set({ github: 'ok-name', x: 'bad name' });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('X:');
    // The valid one in the same request was not written either.
    expect((await api('GET', '/me', { token: alice.token })).body.links.map((l: { value: string }) => l.value)).toEqual(
      ['octocat'],
    );
  });

  it('F-371-AC5: only the known sites, and only text, are taken', async () => {
    for (const links of [{ facebook: 'alice' }, { github: 5 }, { github: { url: 'x' } }, { github: ['octocat'] }]) {
      expect((await set(links as never)).status, JSON.stringify(links)).toBe(400);
    }
    expect((await api('PATCH', '/me', { token: alice.token, body: { links: 'github' } })).status).toBe(400);
    expect((await api('PATCH', '/me', { token: alice.token, body: { links: [{ kind: 'github' }] } })).status).toBe(400);
  });

  it('F-371-AC6: a read-only key cannot change them', async () => {
    const reader = await personWithToken('carol', ['read']);
    expect((await set({ github: 'carol' }, reader)).status).toBe(403);
    expect((await api('GET', '/me', { token: reader.token })).body.links).toEqual([]);
  });

  it('F-371-AC7: stored in account_links, one row per site, with verified_at empty', async () => {
    await set({ github: 'octocat' });
    await set({ github: 'octocat-2' });
    const rows = await db.select().from(accountLinks).where(eq(accountLinks.accountId, alice.account.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'github', value: 'octocat-2', verifiedAt: null });
    // The database refuses a second row for a site and an empty value.
    await expect(
      db.insert(accountLinks).values({ accountId: alice.account.id, kind: 'github', value: 'x' }),
    ).rejects.toThrow();
    await expect(
      db.insert(accountLinks).values({ accountId: alice.account.id, kind: 'x', value: '' }),
    ).rejects.toThrow();
  });

  it('F-371-AC8: a verification stays while the value is the same and goes when it changes', async () => {
    await set({ github: 'octocat', x: 'jack' });
    const when = new Date('2026-12-01T10:00:00Z');
    await db.update(accountLinks).set({ verifiedAt: when }).where(eq(accountLinks.accountId, alice.account.id));
    // Saved again as it was, in another spelling that normalises to the same value.
    await set({ github: '@octocat', x: 'jack2' });
    const links = await listProfileLinks(alice.account.id);
    expect(links.find((l) => l.kind === 'github')?.verifiedAt).toEqual(when);
    expect(links.find((l) => l.kind === 'x')?.verifiedAt).toBeNull();
    // The profile then shows the time.
    const profile = (await api('GET', '/accounts/alice')).body.links;
    expect(profile.find((l: { kind: string }) => l.kind === 'github').verifiedAt).toBe(when.toISOString());
  });

  it('F-371-AC9: clearProfileLinks removes every link of one account, and only its own', async () => {
    await set({ github: 'octocat', website: 'https://example.org' });
    await set({ github: 'bobcat' }, bob);
    expect(await clearProfileLinks(alice.account.id)).toBe(2);
    expect(await clearProfileLinks(alice.account.id)).toBe(0);
    expect((await api('GET', '/accounts/alice')).body.links).toEqual([]);
    expect((await api('GET', '/accounts/bob')).body.links).toHaveLength(1);
    // Inside a transaction of the caller's, so a deletion removes them with the rest or not at all.
    await expect(
      db.transaction(async (tx) => {
        await clearProfileLinks(bob.account.id, tx);
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    expect(await listProfileLinks(bob.account.id)).toHaveLength(1);
    await db.transaction(async (tx) => {
      await clearProfileLinks(bob.account.id, tx);
    });
    expect(await listProfileLinks(bob.account.id)).toHaveLength(0);
  });

  it('F-371-AC10: a row that would not pass today’s check is not shown, so no unchecked link reaches a page', async () => {
    await db.insert(accountLinks).values([
      { accountId: alice.account.id, kind: 'website', value: 'javascript:alert(1)' },
      { accountId: alice.account.id, kind: 'github', value: 'octocat' },
      { accountId: alice.account.id, kind: 'myspace', value: 'tom' },
    ]);
    expect((await api('GET', '/accounts/alice')).body.links.map((l: { kind: string }) => l.kind)).toEqual(['github']);
    expect((await api('GET', '/me', { token: alice.token })).body.links).toHaveLength(1);
  });

  it('F-371-AC11: setProfileLinks takes the same checks from code, and writes none of a refused set', async () => {
    await expect(
      setProfileLinks(alice.account.id, { github: 'fine', website: 'ftp://example.org' }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await listProfileLinks(alice.account.id)).toEqual([]);
    await setProfileLinks(alice.account.id, { github: 'fine' });
    expect(
      await db
        .select()
        .from(accountLinks)
        .where(and(eq(accountLinks.accountId, alice.account.id), eq(accountLinks.kind, 'github'))),
    ).toHaveLength(1);
  });

  it('F-371-AC12: the OpenAPI document describes the links', async () => {
    const doc = (await api('GET', '/openapi.json')).body;
    const schemas = doc.components.schemas;
    expect(Object.keys(schemas.UpdateMeRequest.properties.links.properties)).toEqual([
      'github',
      'orcid',
      'x',
      'bluesky',
      'mastodon',
      'linkedin',
      'website',
    ]);
    expect(schemas.Profile.properties.links).toBeDefined();
    expect(schemas.Me.properties.links).toBeDefined();
    expect(Object.keys(schemas.ProfileLink.properties)).toEqual(['kind', 'value', 'url', 'verifiedAt']);
  });
});
