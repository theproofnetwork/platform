/**
 * The icons of institutions, from their own websites, kept and served from our own origin: which site an institution's
 * icon comes from (the addresses its accounts confirmed), the daily job with a fake site and no network, the route that
 * serves it, the admin's block and the pages that show it. Against a real Postgres; the pieces are in
 * `tests/unit/favicon*.test.ts`, `institution-domain.test.ts` and `ssrf.test.ts`.
 */
import { eq } from 'drizzle-orm';
import { prerender } from 'react-dom/static';
import type { ReactElement, ReactNode } from 'react';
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
vi.mock('@/server/auth', async (original) => ({
  ...(await original<typeof import('@/server/auth')>()),
  viewerFromHeaders: async () => null,
}));

import ComparePage from '@/app/institutions/compare/page';
import InstitutionPage from '@/app/institutions/[name]/page';
import InstitutionsPage from '@/app/institutions/page';
import { GET as logoRoute } from '@/app/institutions/[name]/logo/route';
import { user as authUser } from '@/db/auth-schema';
import { accounts, institutionLogos } from '@/db/schema';
import {
  DEFAULT_LOGO_USER_AGENT,
  LOGO_FETCHER_CHANGED_AT,
  LOGO_NEGATIVE_DAYS,
  LOGO_REFRESH_DAYS,
} from '@/lib/institution-logo';
import { setAdmin } from '@/server/admins';
import type { FetchDeps } from '@/server/favicon-fetch';
import {
  institutionLogoFile,
  institutionLogoInfo,
  institutionLogoNames,
  logoDomainFor,
  refreshInstitutionLogos,
  setLogoBlock,
} from '@/server/institution-logos';
import { api, personWithToken } from './api-client';
import { asStaff, closePool, db, resetDatabase } from './helpers';
import { enc, fakeFetch, page, png, SVG_OK, type Route } from '../fixtures/favicon-fixtures';

beforeEach(async () => {
  await resetDatabase();
}, 60_000);

afterAll(closePool);

type Person = Awaited<ReturnType<typeof personWithToken>>;

const DAY_MS = 86_400_000;
// After `LOGO_FETCHER_CHANGED_AT`, so a "not found" waits its 30 days; I-icon-114 is the one before it.
const T0 = new Date('2027-01-04T12:00:00Z');
const later = (days: number) => new Date(T0.getTime() + days * DAY_MS);
const quiet = () => {};

/** An account at `institution` whose confirmed address is `email` (confirmed unless `verified` is false). */
async function person(handle: string, institution: string | null, email: string, verified = true): Promise<Person> {
  const p = await personWithToken(handle);
  await db.update(accounts).set({ institution }).where(eq(accounts.id, p.account.id));
  await db.update(authUser).set({ email, emailVerified: verified }).where(eq(authUser.id, p.account.userId!));
  return p;
}

/** Two people of `institution` with addresses at `domain`: what makes the domain the institution's. */
async function twoAt(institution: string, domain: string, prefix = 'p') {
  return [
    await person(`${prefix}1`, institution, `ada@${domain}`),
    await person(`${prefix}2`, institution, `bo@${domain}`),
  ];
}

const depsFor = (impl: typeof fetch, over: Partial<FetchDeps> = {}): FetchDeps => ({
  fetch: impl,
  userAgent: DEFAULT_LOGO_USER_AGENT,
  ...over,
});

/** A site at `domain` whose home page points at `/touch.png`. */
function siteAt(domain: string, icon: Route = { type: 'image/png', body: png(150), headers: { ETag: '"v1"' } }) {
  return fakeFetch({
    [`https://${domain}/`]: { type: 'text/html', body: page('<link rel="apple-touch-icon" href="/touch.png">') },
    [`https://${domain}/touch.png`]: icon,
  });
}

const rowOf = async (name: string) =>
  (await db.select().from(institutionLogos).where(eq(institutionLogos.name, name)))[0];

const ctx = (name: string) => ({ params: Promise.resolve({ name }) });
const getLogo = (name: string, headers: Record<string, string> = {}) =>
  logoRoute(new Request(`http://test.local/institutions/${name}/logo`, { headers }), ctx(name));

async function admin(name: string) {
  const p = await personWithToken(name, ['read', 'trade', 'admin']);
  await asStaff(p.account);
  return { ...p, account: await setAdmin(p.account, true, db) };
}

describe('which site an institution’s icon comes from', () => {
  it('I-icon-72: the domain the confirmed accounts share, subdomains of one institution counting as one', async () => {
    await person('a1', 'ETH Zurich', 'ada@inf.ethz.ch');
    await person('a2', 'ETH Zurich', 'bo@math.ethz.ch');
    await person('a3', 'ETH Zurich', 'cy@ethz.ch');
    expect(await logoDomainFor('ETH Zurich', db)).toBe('ethz.ch');
  });

  it('I-icon-73: one confirmed account is enough; a tie, an address not confirmed, free-mail and the platform’s own are not', async () => {
    await person('b1', 'Solo College', 'ada@solo.edu');
    expect(await logoDomainFor('Solo College', db)).toBe('solo.edu');

    await twoAt('Tie College', 'one.edu', 't1');
    await twoAt('Tie College', 'two.edu', 't2');
    expect(await logoDomainFor('Tie College', db)).toBeNull();
    await person('t3', 'Tie College', 'cy@one.edu');
    expect(await logoDomainFor('Tie College', db)).toBe('one.edu');

    // An address that is not confirmed gives nothing; a confirmed one beside it gives its own domain.
    await person('u1', 'Unconfirmed College', 'ada@unconfirmed.edu', false);
    expect(await logoDomainFor('Unconfirmed College', db)).toBeNull();
    await person('u2', 'Unconfirmed College', 'bo@confirmed.edu');
    expect(await logoDomainFor('Unconfirmed College', db)).toBe('confirmed.edu');

    await person('m1', 'Mail College', 'ada@gmail.com');
    await person('m2', 'Mail College', 'bo@gmail.com');
    await person('m3', 'Mail College', 'cy@yahoo.co.uk');
    await person('m4', 'Mail College', 'di@yahoo.co.uk');
    expect(await logoDomainFor('Mail College', db)).toBeNull();

    await person('q1', 'Staff College', 'ada@qedmarket.com');
    expect(await logoDomainFor('Staff College', db)).toBeNull();
    await person('q2', 'Staff College', 'bo@qedmarket.com');
    expect(await logoDomainFor('Staff College', db)).toBeNull();

    // A name nobody has.
    expect(await logoDomainFor('Nowhere', db)).toBeNull();
  });

  it('I-icon-74: other institutions’ accounts do not count, and neither do deleted, house or bot accounts', async () => {
    const c1 = await person('c1', 'Mixed College', 'ada@mixed.edu');
    await person('c2', 'Other College', 'bo@other.edu');
    expect(await logoDomainFor('Mixed College', db)).toBe('mixed.edu');
    expect(await logoDomainFor('Other College', db)).toBe('other.edu');

    const now = new Date();
    for (const flag of [{ deletionRequestedAt: now, deletedAt: now }, { isBot: true }, { isHouse: true }]) {
      await db.update(accounts).set(flag).where(eq(accounts.id, c1.account.id));
      expect(await logoDomainFor('Mixed College', db), JSON.stringify(flag)).toBeNull();
      await db
        .update(accounts)
        .set({ deletedAt: null, deletionRequestedAt: null, isBot: false, isHouse: false })
        .where(eq(accounts.id, c1.account.id));
    }
    expect(await logoDomainFor('Mixed College', db)).toBe('mixed.edu');
  });

  it('I-icon-75: people who hide their institution still count: addresses are read, not who shows what', async () => {
    const [a, b] = await twoAt('Quiet College', 'quiet.edu');
    await db.update(accounts).set({ showInstitution: false }).where(eq(accounts.id, a.account.id));
    await db.update(accounts).set({ showInstitution: false }).where(eq(accounts.id, b.account.id));
    expect(await logoDomainFor('Quiet College', db)).toBe('quiet.edu');
  });
});

describe('the daily job', () => {
  it('replaces freshly cached mail icons and retries fresh misses when an official source is available', async () => {
    const sourceUrl = 'https://www.pku.edu.cn/pku_logo_red.png';
    await person('pku-student', '北京大学', 'ada@stu.pku.edu.cn');
    await person('pku-staff', 'Peking University', 'bo@pku.edu.cn');
    await db.insert(institutionLogos).values([
      {
        name: '北京大学',
        domain: 'stu.pku.edu.cn',
        sourceUrl: 'https://mail.stu.pku.edu.cn/favicon.ico',
        mime: 'image/png',
        bytes: Buffer.from(png(16)),
        etag: '"mail"',
        fetchedAt: T0,
      },
      { name: 'Peking University', notFoundAt: T0 },
    ]);
    const { fetch, asked } = fakeFetch({
      [sourceUrl]: { type: 'image/png', body: png(150), headers: { ETag: '"university"' } },
    });

    const report = await refreshInstitutionLogos({ database: db, deps: depsFor(fetch), now: later(1), log: quiet });

    expect(report.found).toEqual(expect.arrayContaining(['北京大学', 'Peking University']));
    expect(asked.map((request) => request.url)).toEqual([sourceUrl, sourceUrl]);
    for (const name of ['北京大学', 'Peking University']) {
      expect(await rowOf(name)).toMatchObject({ domain: 'www.pku.edu.cn', sourceUrl, etag: '"university"' });
    }
  });

  it('keeps a failed official source on the negative cache and skips blocked institutions', async () => {
    await person('pku-student', '北京大学', 'ada@stu.pku.edu.cn');
    await person('pku-staff', 'Peking University', 'bo@pku.edu.cn');
    await db.insert(institutionLogos).values({ name: 'Peking University', blocked: true });
    const sourceUrl = 'https://www.pku.edu.cn/pku_logo_red.png';
    const { fetch } = fakeFetch({
      [sourceUrl]: { status: 302, headers: { Location: 'https://mail.stu.pku.edu.cn/favicon.ico' } },
    });

    expect(await refreshInstitutionLogos({ database: db, deps: depsFor(fetch), now: T0, log: quiet }))
      .toMatchObject({ looked: 1, notFound: 1 });
    expect(await rowOf('北京大学')).toMatchObject({ sourceUrl, bytes: null, notFoundReason: 'refused: another site' });
    expect(await refreshInstitutionLogos({ database: db, deps: depsFor(fetch), now: later(1), log: quiet }))
      .toMatchObject({ looked: 0 });
  });

  it('I-icon-76: an institution with one account gets the icon of that account’s domain, and only the domain is kept', async () => {
    await person('p1', 'Example University', 'ada@example.edu');
    const site = siteAt('example.edu');
    const report = await refreshInstitutionLogos({ deps: depsFor(site.fetch), database: db, now: T0, log: quiet });
    expect(report).toEqual({ looked: 1, found: ['Example University'], notFound: 0, failed: 0 });

    const row = await rowOf('Example University');
    expect(row).toMatchObject({
      name: 'Example University',
      domain: 'example.edu',
      sourceUrl: 'https://example.edu/touch.png',
      mime: 'image/png',
      etag: '"v1"',
      blocked: false,
      notFoundAt: null,
    });
    expect(row.fetchedAt).toEqual(T0);
    expect(Buffer.compare(row.bytes!, Buffer.from(png(150)))).toBe(0);
    // Nothing of an account: no address, no handle, no count in any column.
    for (const [column, value] of Object.entries(row)) {
      if (typeof value === 'string') expect(value, column).not.toMatch(/@|ada|bo\b|p1|p2/);
    }
    expect(Object.keys(row).sort()).toEqual(
      [
        'blocked',
        'blockedAt',
        'blockedBy',
        'blockedReason',
        'bytes',
        'domain',
        'etag',
        'fetchedAt',
        'lastModified',
        'mime',
        'name',
        'notFoundAt',
        'notFoundReason',
        'sourceUrl',
        'updatedAt',
      ].sort(),
    );
    // The fetcher only asked the institution's own site, as itself.
    expect(site.asked.map((a) => new URL(a.url).host)).toEqual(['example.edu', 'example.edu']);
    expect(site.asked.every((a) => a.headers.get('user-agent') === DEFAULT_LOGO_USER_AGENT)).toBe(true);

    expect(await institutionLogoNames(db)).toEqual(new Set(['Example University']));
    expect(await institutionLogoInfo('Example University', db)).toEqual({ domain: 'example.edu' });
    const file = await institutionLogoFile('Example University', db);
    expect(file).toMatchObject({ mime: 'image/png', fetchedAt: T0 });
  });

  it('I-icon-77: an institution with no usable address is not looked up on any site, and is left alone for 30 days', async () => {
    const s1 = await person('s1', 'Solo College', 'ada@gmail.com');
    const site = fakeFetch({});
    const first = await refreshInstitutionLogos({ deps: depsFor(site.fetch), database: db, now: T0, log: quiet });
    expect(first).toEqual({ looked: 1, found: [], notFound: 1, failed: 0 });
    expect(site.asked).toEqual([]);
    expect(await rowOf('Solo College')).toMatchObject({
      domain: null,
      bytes: null,
      notFoundAt: T0,
      notFoundReason: 'no usable domain among the accounts’ confirmed addresses',
    });

    // Not again the next day, nor on day 29; on day 30 it is looked at again.
    for (const days of [1, LOGO_NEGATIVE_DAYS - 1]) {
      const again = await refreshInstitutionLogos({
        deps: depsFor(site.fetch),
        database: db,
        now: later(days),
        log: quiet,
      });
      expect(again.looked, `day ${days}`).toBe(0);
    }
    // The account now has a confirmed address at the institution: the next look finds the site.
    await db.update(authUser).set({ email: 'ada@solo.edu' }).where(eq(authUser.id, s1.account.userId!));
    const solo = siteAt('solo.edu');
    const due = await refreshInstitutionLogos({
      deps: depsFor(solo.fetch),
      database: db,
      now: later(LOGO_NEGATIVE_DAYS),
      log: quiet,
    });
    expect(due).toEqual({ looked: 1, found: ['Solo College'], notFound: 0, failed: 0 });
    expect(await rowOf('Solo College')).toMatchObject({ domain: 'solo.edu', notFoundAt: null, notFoundReason: null });
  });

  it('I-icon-78: a site with no icon is remembered with the reason and its domain, and no icon is made up', async () => {
    await twoAt('Bare College', 'bare.edu');
    const site = fakeFetch({ 'https://bare.edu/': { type: 'text/html', body: page('') } });
    const report = await refreshInstitutionLogos({ deps: depsFor(site.fetch), database: db, now: T0, log: quiet });
    expect(report).toMatchObject({ looked: 1, found: [], notFound: 1 });
    const row = await rowOf('Bare College');
    expect(row).toMatchObject({ domain: null, bytes: null, notFoundAt: T0 });
    expect(row.notFoundReason).toMatch(/^bare\.edu: /);
    expect(await institutionLogoNames(db)).toEqual(new Set());
    expect((await getLogo('Bare%20College')).status).toBe(404);
  });

  it('I-icon-113: a site that does not answer at all is asked again on the next run, not in 30 days', async () => {
    await twoAt('Down College', 'down.edu');
    const down = await refreshInstitutionLogos({
      deps: depsFor(fakeFetch({}).fetch),
      database: db,
      now: T0,
      log: quiet,
    });
    expect(down).toEqual({ looked: 1, found: [], notFound: 0, failed: 1 });
    expect(await rowOf('Down College')).toBeUndefined();
    const up = await refreshInstitutionLogos({
      deps: depsFor(siteAt('down.edu').fetch),
      database: db,
      now: later(1),
      log: quiet,
    });
    expect(up.found).toEqual(['Down College']);
  });

  it('I-icon-114: a "not found" from before the fetcher last changed is looked at again on the next run', async () => {
    await twoAt('Old College', 'old.edu');
    const before = new Date(LOGO_FETCHER_CHANGED_AT.getTime() - DAY_MS);
    const bare = fakeFetch({ 'https://old.edu/': { type: 'text/html', body: page('') } });
    await refreshInstitutionLogos({ deps: depsFor(bare.fetch), database: db, now: before, log: quiet });
    expect(await rowOf('Old College')).toMatchObject({ notFoundAt: before });
    // The next day, not 30 days later: the new fetcher may find what the old one missed.
    const again = await refreshInstitutionLogos({
      deps: depsFor(siteAt('old.edu').fetch),
      database: db,
      now: new Date(before.getTime() + DAY_MS),
      log: quiet,
    });
    expect(again.found).toEqual(['Old College']);
  });

  it('I-icon-115: a run for one institution (a new account’s) looks at that one only', async () => {
    await twoAt('First College', 'first.edu', 'f');
    await twoAt('Second College', 'second.edu', 's');
    const site = fakeFetch({
      'https://first.edu/': { type: 'text/html', body: page('<link rel="apple-touch-icon" href="/touch.png">') },
      'https://first.edu/touch.png': { type: 'image/png', body: png() },
    });
    const one = await refreshInstitutionLogos({
      deps: depsFor(site.fetch),
      database: db,
      now: T0,
      names: ['First College'],
      log: quiet,
    });
    expect(one).toEqual({ looked: 1, found: ['First College'], notFound: 0, failed: 0 });
    expect(site.asked.every((a) => a.url.startsWith('https://first.edu/'))).toBe(true);
    // Once it has an icon, another account from it asks nobody.
    const again = await refreshInstitutionLogos({
      deps: depsFor(site.fetch),
      database: db,
      now: T0,
      names: ['First College'],
      log: quiet,
    });
    expect(again.looked).toBe(0);
  });

  it('I-icon-79: a hidden institution is never looked up, however many accounts it has', async () => {
    const people = await twoAt('Hidden College', 'hidden.edu');
    for (const p of people)
      await db.update(accounts).set({ showInstitution: false }).where(eq(accounts.id, p.account.id));
    const site = siteAt('hidden.edu');
    const report = await refreshInstitutionLogos({ deps: depsFor(site.fetch), database: db, now: T0, log: quiet });
    expect(report.looked).toBe(0);
    expect(site.asked).toEqual([]);
    expect(await rowOf('Hidden College')).toBeUndefined();
  });

  it('I-icon-80: at most `limit` institutions a run, the others the next time', async () => {
    for (const [i, domain] of ['one.edu', 'two.edu', 'three.edu'].entries())
      await twoAt(`College ${i}`, domain, `l${i}`);
    const site = fakeFetch({
      ...Object.fromEntries(
        ['one.edu', 'two.edu', 'three.edu'].flatMap((d) => [
          [
            `https://${d}/`,
            { type: 'text/html', body: page('<link rel="apple-touch-icon" href="/touch.png">') } as Route,
          ],
          [`https://${d}/touch.png`, { type: 'image/png', body: png() } as Route],
        ]),
      ),
    });
    const first = await refreshInstitutionLogos({
      deps: depsFor(site.fetch),
      database: db,
      now: T0,
      limit: 2,
      log: quiet,
    });
    expect(first.looked).toBe(2);
    const second = await refreshInstitutionLogos({
      deps: depsFor(site.fetch),
      database: db,
      now: T0,
      limit: 2,
      log: quiet,
    });
    expect(second.looked).toBe(1);
    const third = await refreshInstitutionLogos({
      deps: depsFor(site.fetch),
      database: db,
      now: T0,
      limit: 2,
      log: quiet,
    });
    expect(third.looked).toBe(0);
    expect((await institutionLogoNames(db)).size).toBe(3);
  });

  it('I-icon-81: a found icon is asked for again after 90 days, with its validators; a 304 only renews it', async () => {
    await twoAt('Example University', 'example.edu');
    await refreshInstitutionLogos({ deps: depsFor(siteAt('example.edu').fetch), database: db, now: T0, log: quiet });

    const early = siteAt('example.edu');
    const notYet = await refreshInstitutionLogos({
      deps: depsFor(early.fetch),
      database: db,
      now: later(LOGO_REFRESH_DAYS - 1),
      log: quiet,
    });
    expect(notYet.looked).toBe(0);
    expect(early.asked).toEqual([]);

    const site = siteAt('example.edu', { status: 304 });
    const due = later(LOGO_REFRESH_DAYS);
    const report = await refreshInstitutionLogos({ deps: depsFor(site.fetch), database: db, now: due, log: quiet });
    expect(report).toEqual({ looked: 1, found: ['Example University'], notFound: 0, failed: 0 });
    // Straight to the icon it came from, with its ETag: not the home page again.
    expect(site.asked.map((a) => a.url)).toEqual(['https://example.edu/touch.png']);
    expect(site.asked[0].headers.get('if-none-match')).toBe('"v1"');
    const row = await rowOf('Example University');
    expect(row.fetchedAt).toEqual(due);
    expect(Buffer.compare(row.bytes!, Buffer.from(png(150)))).toBe(0);
  });

  it('I-icon-82: a changed icon replaces the old one; one that is gone is dropped; a site that fails leaves it', async () => {
    await twoAt('Example University', 'example.edu');
    await refreshInstitutionLogos({ deps: depsFor(siteAt('example.edu').fetch), database: db, now: T0, log: quiet });

    const changed = siteAt('example.edu', { type: 'image/svg+xml', body: enc(SVG_OK), headers: { ETag: '"v2"' } });
    const t1 = later(100);
    await refreshInstitutionLogos({ deps: depsFor(changed.fetch), database: db, now: t1, log: quiet });
    expect(await rowOf('Example University')).toMatchObject({
      mime: 'image/svg+xml',
      etag: '"v2"',
      fetchedAt: t1,
      notFoundAt: null,
    });

    // The site is down: nothing changes, and it is tried again at the next run.
    const down = fakeFetch({});
    const t2 = later(200);
    const failed = await refreshInstitutionLogos({ deps: depsFor(down.fetch), database: db, now: t2, log: quiet });
    expect(failed).toEqual({ looked: 1, found: [], notFound: 0, failed: 1 });
    expect(await rowOf('Example University')).toMatchObject({ mime: 'image/svg+xml', fetchedAt: t1 });
    const retried = await refreshInstitutionLogos({ deps: depsFor(down.fetch), database: db, now: t2, log: quiet });
    expect(retried.looked).toBe(1);

    // The icon is gone from the site: it is no longer served.
    const gone = siteAt('example.edu', { status: 404 });
    const t3 = later(300);
    const dropped = await refreshInstitutionLogos({ deps: depsFor(gone.fetch), database: db, now: t3, log: quiet });
    expect(dropped).toMatchObject({ looked: 1, found: [], notFound: 1 });
    expect(await rowOf('Example University')).toMatchObject({ bytes: null, mime: null, domain: null, notFoundAt: t3 });
    expect((await getLogo('Example%20University')).status).toBe(404);
    expect(await institutionLogoNames(db)).toEqual(new Set());
  });

  it('I-icon-83: when the accounts’ domain changes, the icon of the new domain replaces the old one', async () => {
    const [a, b] = await twoAt('Example University', 'old.edu');
    await refreshInstitutionLogos({ deps: depsFor(siteAt('old.edu').fetch), database: db, now: T0, log: quiet });
    expect((await rowOf('Example University')).domain).toBe('old.edu');

    for (const [p, email] of [
      [a, 'ada@new.edu'],
      [b, 'bo@new.edu'],
    ] as const) {
      await db.update(authUser).set({ email }).where(eq(authUser.id, p.account.userId!));
    }
    const site = siteAt('new.edu', { type: 'image/png', body: png(90, 3), headers: { ETag: '"n1"' } });
    const report = await refreshInstitutionLogos({
      deps: depsFor(site.fetch),
      database: db,
      now: later(LOGO_REFRESH_DAYS),
      log: quiet,
    });
    expect(report.found).toEqual(['Example University']);
    expect(await rowOf('Example University')).toMatchObject({
      domain: 'new.edu',
      sourceUrl: 'https://new.edu/touch.png',
      etag: '"n1"',
    });
    expect(site.asked.every((a) => new URL(a.url).host === 'new.edu')).toBe(true);
  });

  it('I-icon-84: an icon asked for on a site that sends it elsewhere or too large leaves the monogram', async () => {
    await twoAt('Odd College', 'odd.edu');
    const site = fakeFetch({
      'https://odd.edu/': { type: 'text/html', body: page('<link rel="apple-touch-icon" href="/touch.png">') },
      'https://odd.edu/touch.png': { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } },
      'https://odd.edu/favicon.ico': { type: 'image/x-icon', body: new Uint8Array(0) },
    });
    const report = await refreshInstitutionLogos({ deps: depsFor(site.fetch), database: db, now: T0, log: quiet });
    expect(report).toMatchObject({ notFound: 1, found: [] });
    expect(site.asked.map((a) => a.url)).not.toContain('http://169.254.169.254/latest/meta-data/');
    expect(await institutionLogoNames(db)).toEqual(new Set());
  });
});

describe('a block by an admin', () => {
  it('I-icon-85: a blocked name is never fetched or touched, before or after an icon exists', async () => {
    const boss = await admin('boss');
    await twoAt('Example University', 'example.edu');
    await setLogoBlock('Example University', 'Not theirs.', boss.account.id, db, T0);
    const site = siteAt('example.edu');
    const report = await refreshInstitutionLogos({
      deps: depsFor(site.fetch),
      database: db,
      now: later(1000),
      log: quiet,
    });
    expect(report.looked).toBe(0);
    expect(site.asked).toEqual([]);
    expect(await rowOf('Example University')).toMatchObject({
      blocked: true,
      blockedReason: 'Not theirs.',
      blockedBy: boss.account.id,
      bytes: null,
    });
  });

  it('I-icon-86: a block placed while the icon is being fetched wins: the icon is not kept', async () => {
    const boss = await admin('boss');
    await twoAt('Example University', 'example.edu');
    const site = siteAt('example.edu');
    // The admin blocks it now, while the fetcher has the answer in its hands: the table has no row yet, so the block
    // is a new row that the keep must not overwrite.
    const fetchThenBlock: typeof fetch = async (input, init) => {
      const res = await site.fetch(input, init);
      if (String(input).endsWith('/touch.png'))
        await setLogoBlock('Example University', 'Raced.', boss.account.id, db, T0);
      return res;
    };
    await refreshInstitutionLogos({ deps: depsFor(fetchThenBlock), database: db, now: T0, log: quiet });
    expect(await rowOf('Example University')).toMatchObject({ blocked: true, blockedReason: 'Raced.', bytes: null });
    expect(await institutionLogoNames(db)).toEqual(new Set());
    expect((await getLogo('Example%20University')).status).toBe(404);
  });

  it('I-icon-87: blocking hides a kept icon everywhere at once; allowing it again brings the same icon back', async () => {
    const boss = await admin('boss');
    await twoAt('Example University', 'example.edu');
    await refreshInstitutionLogos({ deps: depsFor(siteAt('example.edu').fetch), database: db, now: T0, log: quiet });
    expect((await getLogo('Example%20University')).status).toBe(200);

    await setLogoBlock('Example University', 'Because.', boss.account.id, db);
    expect((await getLogo('Example%20University')).status).toBe(404);
    expect(await institutionLogoNames(db)).toEqual(new Set());
    expect(await institutionLogoInfo('Example University', db)).toBeNull();
    // Not refreshed either, however old.
    const silent = fakeFetch({});
    await refreshInstitutionLogos({ deps: depsFor(silent.fetch), database: db, now: later(1000), log: quiet });
    expect(silent.asked).toEqual([]);

    await setLogoBlock('Example University', null, boss.account.id, db);
    const back = await getLogo('Example%20University');
    expect(back.status).toBe(200);
    expect(Buffer.from(await back.arrayBuffer()).equals(Buffer.from(png(150)))).toBe(true);
  });

  it('I-icon-88: PUT /admin/institution-logos/{name}: an admin blocks and allows; anyone else gets 403, nobody 401', async () => {
    const boss = await admin('boss');
    const ada = await personWithToken('ada');
    await twoAt('Example University', 'example.edu');
    await refreshInstitutionLogos({ deps: depsFor(siteAt('example.edu').fetch), database: db, now: T0, log: quiet });

    const path = '/admin/institution-logos/Example%20University';
    expect((await api('PUT', path, { token: ada.token, body: { reason: 'x' } })).status).toBe(403);
    expect((await api('PUT', path, { body: { reason: 'x' } })).status).toBe(401);
    expect((await getLogo('Example%20University')).status).toBe(200);

    expect((await api('PUT', path, { token: boss.token, body: { reason: '   ' } })).status).toBe(400);
    expect((await api('PUT', path, { token: boss.token, body: {} })).status).toBe(400);
    const blocked = await api('PUT', path, { token: boss.token, body: { reason: '  They asked.  ' } });
    expect(blocked.status).toBe(200);
    expect(blocked.body).toEqual({ name: 'Example University', blocked: true, blockedReason: 'They asked.' });
    expect((await getLogo('Example%20University')).status).toBe(404);

    const allowed = await api('PUT', path, { token: boss.token, body: { reason: null } });
    expect(allowed.body).toEqual({ name: 'Example University', blocked: false, blockedReason: null });
    expect((await getLogo('Example%20University')).status).toBe(200);

    // Before any icon exists, too.
    const early = await api('PUT', '/admin/institution-logos/Not%20Yet', {
      token: boss.token,
      body: { reason: 'Never.' },
    });
    expect(early.status).toBe(200);
    expect(await rowOf('Not Yet')).toMatchObject({ blocked: true, bytes: null });
    // No other method.
    expect((await api('GET', path, { token: boss.token })).status).toBe(405);
  });
});

describe('the route that serves an icon', () => {
  async function kept(icon: Route = { type: 'image/png', body: png(150), headers: { ETag: '"v1"' } }) {
    await twoAt('Example University', 'example.edu');
    await refreshInstitutionLogos({
      deps: depsFor(siteAt('example.edu', icon).fetch),
      database: db,
      now: T0,
      log: quiet,
    });
  }

  it('I-icon-89: the bytes, with their own type and headers that let nothing run, load or be used from elsewhere', async () => {
    await kept();
    for (const name of ['Example%20University', 'Example University']) {
      const res = await getLogo(name);
      expect(res.status, name).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(res.headers.get('content-length')).toBe('150');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
      expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
      expect(res.headers.get('cache-control')).toBe('public, max-age=86400, stale-while-revalidate=604800');
      expect(res.headers.get('content-disposition')).toBe('inline');
      expect(Buffer.from(await res.arrayBuffer()).equals(Buffer.from(png(150)))).toBe(true);
    }
  });

  it('I-icon-90: an SVG goes out as an SVG, under the same policy', async () => {
    await kept({ type: 'image/svg+xml', body: enc(SVG_OK) });
    const res = await getLogo('Example%20University');
    expect(res.headers.get('content-type')).toBe('image/svg+xml');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await res.text()).toBe(SVG_OK);
  });

  it('I-icon-91: a validator that still matches is answered 304 with no body, a new icon has a new one', async () => {
    await kept();
    const first = await getLogo('Example%20University');
    const etag = first.headers.get('etag')!;
    expect(etag).toMatch(/^"[0-9a-z]+-[0-9a-z]+"$/);
    const same = await getLogo('Example%20University', { 'If-None-Match': etag });
    expect(same.status).toBe(304);
    expect(await same.text()).toBe('');
    expect(same.headers.get('etag')).toBe(etag);
    expect(same.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await getLogo('Example%20University', { 'If-None-Match': '"other"' })).status).toBe(200);

    const changed = siteAt('example.edu', { type: 'image/png', body: png(151), headers: { ETag: '"v2"' } });
    await refreshInstitutionLogos({ deps: depsFor(changed.fetch), database: db, now: later(100), log: quiet });
    const next = await getLogo('Example%20University', { 'If-None-Match': etag });
    expect(next.status).toBe(200);
    expect(next.headers.get('etag')).not.toBe(etag);
  });

  it('I-icon-92: an unknown name, a hidden one, one without an icon and a blocked one answer the same 404', async () => {
    const boss = await admin('boss');
    await kept();
    const people = await twoAt('Hidden College', 'hidden.edu', 'h');
    for (const p of people)
      await db.update(accounts).set({ showInstitution: false }).where(eq(accounts.id, p.account.id));
    // A row for a hidden institution does not make it served either.
    await db.insert(institutionLogos).values({
      name: 'Hidden College',
      domain: 'hidden.edu',
      sourceUrl: 'https://hidden.edu/touch.png',
      mime: 'image/png',
      bytes: Buffer.from(png()),
      fetchedAt: T0,
    });
    await twoAt('Plain College', 'plain.edu', 'pl');
    await twoAt('Blocked College', 'blocked.edu', 'bl');
    await setLogoBlock('Blocked College', 'No.', boss.account.id, db);

    const names = ['Nowhere', 'Hidden%20College', 'Plain%20College', 'Blocked%20College', '%E0%A4%A', ''];
    const answers = await Promise.all(names.map((n) => getLogo(n)));
    for (const [i, res] of answers.entries()) {
      expect(res.status, names[i]).toBe(404);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toBe('public, max-age=300');
      expect(res.headers.get('content-type'), names[i]).not.toMatch(/^image\//);
    }
    expect(new Set(await Promise.all(answers.map((r) => r.text()))).size).toBe(1);
    expect((await getLogo('Example%20University')).status).toBe(200);
  });
});

describe('the pages that show it', () => {
  async function streamed(node: ReactNode): Promise<string> {
    const { prelude } = await prerender(node);
    return (await new Response(prelude).text()).replaceAll('<!-- -->', '');
  }

  /** The mark in front of a name's link, as it renders. */
  const markBefore = (html: string, name: string) => {
    const at = html.indexOf(`>${name}<`);
    expect(at, `${name} is on the page`).toBeGreaterThan(-1);
    return html.slice(Math.max(0, at - 700), at);
  };

  it('I-icon-93: the board, the comparison and the institution’s page show the icon of one that has it, a monogram for the rest', async () => {
    await twoAt('Example University', 'example.edu', 'e');
    await twoAt('Plain College', 'plain.edu', 'pl');
    // Only Example University gets an icon: plain.edu has a page with none.
    const site = fakeFetch({
      'https://example.edu/': { type: 'text/html', body: page('<link rel="apple-touch-icon" href="/touch.png">') },
      'https://example.edu/touch.png': { type: 'image/png', body: png() },
      'https://plain.edu/': { type: 'text/html', body: page('') },
    });
    await refreshInstitutionLogos({ deps: depsFor(site.fetch), database: db, now: T0, log: quiet });
    expect(await institutionLogoNames(db)).toEqual(new Set(['Example University']));

    const board = await streamed(await InstitutionsPage({ searchParams: Promise.resolve({}) }));
    expect(markBefore(board, 'Example University')).toContain('src="/institutions/Example%20University/logo"');
    expect(markBefore(board, 'Plain College')).not.toContain('/logo"');
    expect(markBefore(board, 'Plain College')).toContain('data-institution-mark="monogram"');
    // The image is ours, never the institution’s site.
    expect(board).not.toContain('example.edu/');

    const compare = await streamed(
      await ComparePage({ searchParams: Promise.resolve({ a: 'Example University', b: 'Plain College' }) }),
    );
    expect(compare).toContain('src="/institutions/Example%20University/logo"');
    expect(compare).toContain('data-institution-mark="monogram"');

    const own = await streamed(
      (await InstitutionPage({ params: Promise.resolve({ name: 'Example University' }) })) as ReactElement,
    );
    expect(own).toContain('src="/institutions/Example%20University/logo"');
    expect(own).toContain('data-institution-icon-source');
    expect(own).toContain('Icon from');
    expect(own).toContain('href="https://example.edu"');
    expect(own).toContain('Remove or report');
    expect(own).toContain('mailto:');
    expect(own).toContain('subject=Icon%20of%20Example%20University%20(example.edu)');

    // Grey until hovered in the list and the comparison; always in colour on the institution's own page.
    const imgOf = (html: string) => html.match(/<img[^>]*>/)![0];
    expect(imgOf(board)).toContain('grayscale');
    expect(imgOf(compare)).toContain('grayscale');
    expect(imgOf(own)).not.toMatch(/grayscale|opacity|group-/);

    const plain = await streamed(
      (await InstitutionPage({ params: Promise.resolve({ name: 'Plain College' }) })) as ReactElement,
    );
    expect(plain).not.toContain('data-institution-icon-source');
    expect(plain).not.toContain('Icon from');
    expect(plain).not.toContain('/logo"');
  });

  it('I-icon-94: a blocked icon is gone from every page, and its attribution with it', async () => {
    const boss = await admin('boss');
    await twoAt('Example University', 'example.edu', 'e');
    await refreshInstitutionLogos({ deps: depsFor(siteAt('example.edu').fetch), database: db, now: T0, log: quiet });
    await setLogoBlock('Example University', 'No.', boss.account.id, db);
    const board = await streamed(await InstitutionsPage({ searchParams: Promise.resolve({}) }));
    expect(board).not.toContain('/logo"');
    expect(board).toContain('data-institution-mark="monogram"');
    const own = await streamed(
      (await InstitutionPage({ params: Promise.resolve({ name: 'Example University' }) })) as ReactElement,
    );
    expect(own).not.toContain('Icon from');
    expect(own).not.toContain('/logo"');
  });
});
