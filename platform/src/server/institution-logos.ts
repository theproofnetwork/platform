import { and, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '@/db';
import { user as authUser } from '@/db/auth-schema';
import { accounts, institutionLogos } from '@/db/schema';
import { chooseInstitutionDomain, registrableDomain } from '@/lib/institution-domain';
import {
  logoUserAgent,
  ROR_LOGO_DISCOVERY_AT,
  LOGO_FETCHER_CHANGED_AT,
  LOGO_NEGATIVE_DAYS,
  LOGO_PAUSE_MS,
  LOGO_REFRESH_DAYS,
  LOGOS_PER_RUN,
} from '@/lib/institution-logo';
import { STAFF_EMAIL_DOMAIN } from '@/lib/staff';
import { discoverIcon, revalidateIcon, type FetchDeps, type FoundIcon } from './favicon-fetch';
import { institutionForEmail, institutionRorForEmail } from './institution-domains';
import type { Db } from './ledger';
import { background, onWorkers } from './runtime';
import { rankedInstitutions } from './views';

/**
 * The icons of institutions (#icons): which site an institution's icon comes from, keeping it in `institution_logos`,
 * and refreshing it. The pages read only this table (`institutionLogoNames`); nothing is fetched while a page is built.
 * `refreshInstitutionLogos` does the fetching, from the daily job (`src/worker.ts`) and `npm run institutions:logos`.
 *
 * Which institutions: those the ranking shows (`rankedInstitutions`, #370), so an institution that is hidden never has a
 * row made. Prefer the site registered in ROR for an account's allowlisted institutional domain, then vote by
 * confirmed account (`chooseInstitutionDomain`). Only the winning domain is stored.
 */

/** The domains that are ours: an address there never decides an institution's site. */
function ownDomains(): string[] {
  const site = process.env.BETTER_AUTH_URL;
  let host: string | null = null;
  try {
    host = site ? registrableDomain(new URL(site).hostname) : null;
  } catch {
    host = null;
  }
  return host ? [STAFF_EMAIL_DOMAIN, host] : [STAFF_EMAIL_DOMAIN];
}

/**
 * The confirmed addresses of the accounts that give this institution, one per account: the people, not the house, the
 * platform, the admins, agents or deleted accounts. Accounts that hide their institution are included. Only for
 * `chooseInstitutionDomain`: nothing of it is kept or shown.
 */
async function addressesOf(name: string, database: Db): Promise<{ accountId: string; email: string }[]> {
  return database
    .select({ accountId: accounts.id, email: authUser.email })
    .from(accounts)
    .innerJoin(authUser, eq(accounts.userId, authUser.id))
    .where(
      and(
        eq(accounts.institution, name),
        eq(authUser.emailVerified, true),
        eq(accounts.isHouse, false),
        eq(accounts.isPlatform, false),
        eq(accounts.isAdmin, false),
        eq(accounts.isBot, false),
        isNull(accounts.deletedAt),
      ),
    );
}

async function logoSiteFor(name: string, database: Db): Promise<{ domain: string; website?: string } | null> {
  const websites = new Map<string, Set<string>>();
  const domain = chooseInstitutionDomain(await addressesOf(name, database), {
    own: ownDomains(),
    listed: (email) => {
      const match = institutionForEmail(email);
      const website = match && institutionRorForEmail(email, match.domain)?.website;
      if (!website) return match?.domain ?? null;
      const host = new URL(website).hostname;
      const candidates = websites.get(host) ?? new Set<string>();
      candidates.add(website);
      websites.set(host, candidates);
      return host;
    },
  });
  if (!domain) return null;
  const candidates = websites.get(domain);
  if (candidates && candidates.size > 1) return null;
  return { domain, website: candidates?.values().next().value };
}

/** The site an institution's icon is taken from, or null: see `chooseInstitutionDomain`. */
export async function logoDomainFor(name: string, database: Db = getDb()): Promise<string | null> {
  return (await logoSiteFor(name, database))?.domain ?? null;
}

/** The names that have an icon to show: found and not blocked. One small read, no pictures. */
export async function institutionLogoNames(database: Db = getDb()): Promise<Set<string>> {
  const rows = await database
    .select({ name: institutionLogos.name })
    .from(institutionLogos)
    .where(and(sql`${institutionLogos.bytes} is not null`, eq(institutionLogos.blocked, false)));
  return new Set(rows.map((r) => r.name));
}

/** What an institution's page says of its icon: the site it came from, or null when it shows none. */
export async function institutionLogoInfo(name: string, database: Db = getDb()): Promise<{ domain: string } | null> {
  const [row] = await database
    .select({ domain: institutionLogos.domain })
    .from(institutionLogos)
    .where(
      and(
        eq(institutionLogos.name, name),
        sql`${institutionLogos.bytes} is not null`,
        eq(institutionLogos.blocked, false),
      ),
    );
  return row?.domain ? { domain: row.domain } : null;
}

/** The icon to serve, with what makes its validator; null if there is none or it is blocked. */
export async function institutionLogoFile(
  name: string,
  database: Db = getDb(),
): Promise<{ mime: string; bytes: Buffer; fetchedAt: Date } | null> {
  const [row] = await database
    .select({ mime: institutionLogos.mime, bytes: institutionLogos.bytes, fetchedAt: institutionLogos.fetchedAt })
    .from(institutionLogos)
    .where(and(eq(institutionLogos.name, name), eq(institutionLogos.blocked, false)));
  if (!row?.mime || !row.bytes || !row.fetchedAt) return null;
  return { mime: row.mime, bytes: row.bytes, fetchedAt: row.fetchedAt };
}

/**
 * An admin blocks an institution's icon (`reason` given) or allows it again (`reason: null`). Blocking works before the
 * icon exists, too: a blocked name is never fetched, and a blocked icon is never served. Allowing it again leaves it as it
 * was; the next run looks again if it has nothing.
 */
export async function setLogoBlock(
  name: string,
  reason: string | null,
  adminId: string,
  database: Db = getDb(),
  now: Date = new Date(),
): Promise<{ name: string; blocked: boolean; blockedReason: string | null }> {
  const blocking = reason !== null;
  const set = blocking
    ? { blocked: true, blockedReason: reason, blockedAt: now, blockedBy: adminId, updatedAt: now }
    : { blocked: false, blockedReason: null, blockedAt: null, blockedBy: null, updatedAt: now };
  await database
    .insert(institutionLogos)
    .values({ name, ...set })
    .onConflictDoUpdate({ target: institutionLogos.name, set });
  return { name, blocked: blocking, blockedReason: reason };
}

/** A pacer for `FetchDeps.pace`: the first call goes at once, each later one waits until `ms` after the one before. */
export function makePacer(ms: number = LOGO_PAUSE_MS): () => Promise<void> {
  let last = 0;
  return async () => {
    const wait = last + ms - Date.now();
    if (last !== 0 && wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    last = Date.now();
  };
}

/** The fetcher the job uses: this runtime's `fetch`, the generic user agent (or `LOGO_FETCH_USER_AGENT`), a pause between requests. */
export function defaultFetchDeps(extra: Partial<FetchDeps> = {}): FetchDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    userAgent: logoUserAgent(process.env.LOGO_FETCH_USER_AGENT),
    pace: makePacer(),
    ...extra,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The icon of the institution a new account is from, right after the account is made, if it has none yet: the first
 * person from a university sees its icon at once, not after the daily job. After the response, so signing up never
 * waits on another site. On Workers only: a script or a test that makes accounts asks nobody's site.
 */
export function fetchLogoSoon(name: string): void {
  if (!onWorkers()) return;
  background('institution logo', () => refreshInstitutionLogos({ deps: defaultFetchDeps(), names: [name], limit: 1 }));
}

export interface RefreshReport {
  /** Institutions looked at this run. */
  looked: number;
  /** Names that now have an icon, found or confirmed. */
  found: string[];
  /** Names left without one (the monogram shows). */
  notFound: number;
  /** Icons that could not be asked for and stay as they were. */
  failed: number;
}

/**
 * One run of the job: up to `limit` institutions (20) that need a look, one at a time, the ones with no row first, then
 * the ones whose "not found" is 30 days old, then the icons 90 days old. For each, the site is chosen from the
 * accounts' addresses and its icon fetched (`discoverIcon`), or a kept icon from the same site asked for again with
 * its validators (`revalidateIcon`). An icon whose site changed is replaced; a blocked name is never touched. A name
 * with no icon is remembered for 30 days (`not_found_at`), so it is not asked about every day.
 *
 * A run reads only the first page of each site and its icon, one request at a time with a pause, and logs what it
 * did by institution name and domain: never an address.
 */
export async function refreshInstitutionLogos(options: {
  deps: FetchDeps;
  database?: Db;
  now?: Date;
  limit?: number;
  /** Only these institutions (the one a new account is from), if they need a look; all by default. */
  names?: readonly string[];
  log?: (line: string) => void;
}): Promise<RefreshReport> {
  const database = options.database ?? getDb();
  const now = options.now ?? new Date();
  const limit = options.limit ?? LOGOS_PER_RUN;
  const log = options.log ?? ((line: string) => console.log(`institutions:logos: ${line}`));

  const only = options.names ? new Set(options.names) : null;
  const shown = (await rankedInstitutions(database)).map((i) => i.name).filter((name) => !only || only.has(name));
  const rows = await database
    .select({
      name: institutionLogos.name,
      domain: institutionLogos.domain,
      sourceUrl: institutionLogos.sourceUrl,
      etag: institutionLogos.etag,
      lastModified: institutionLogos.lastModified,
      fetchedAt: institutionLogos.fetchedAt,
      notFoundAt: institutionLogos.notFoundAt,
      blocked: institutionLogos.blocked,
      has: sql<boolean>`${institutionLogos.bytes} is not null`,
    })
    .from(institutionLogos);
  const byName = new Map(rows.map((r) => [r.name, r]));

  // New names first, then "not found" ones due again, then icons due again; the busiest institutions first within each.
  const due: { name: string; rank: number }[] = [];
  for (const name of shown) {
    const row = byName.get(name);
    if (!row) due.push({ name, rank: 0 });
    else if (row.blocked) continue;
    else if (
      !row.has &&
      row.notFoundAt &&
      (now.getTime() - row.notFoundAt.getTime() >= LOGO_NEGATIVE_DAYS * DAY_MS ||
        row.notFoundAt < LOGO_FETCHER_CHANGED_AT)
    ) {
      due.push({ name, rank: 1 });
    } else if (
      row.has && (!row.fetchedAt || row.fetchedAt < ROR_LOGO_DISCOVERY_AT ||
        now.getTime() - row.fetchedAt.getTime() >= LOGO_REFRESH_DAYS * DAY_MS)
    ) {
      due.push({ name, rank: 2 });
    }
  }
  const batch = due.sort((a, b) => a.rank - b.rank).slice(0, limit);

  const report: RefreshReport = { looked: 0, found: [], notFound: 0, failed: 0 };

  /** Keeps an icon, unless an admin blocked the name meanwhile (the `where` of the update). */
  const keep = async (name: string, domain: string, icon: FoundIcon) => {
    const values = {
      domain,
      sourceUrl: icon.sourceUrl,
      mime: icon.mime,
      bytes: Buffer.from(icon.bytes),
      etag: icon.etag,
      lastModified: icon.lastModified,
      fetchedAt: now,
      notFoundAt: null,
      notFoundReason: null,
      updatedAt: now,
    };
    await database
      .insert(institutionLogos)
      .values({ name, ...values })
      .onConflictDoUpdate({
        target: institutionLogos.name,
        set: values,
        setWhere: eq(institutionLogos.blocked, false),
      });
    report.found.push(name);
  };
  /** Remembers that there is no icon (and drops one that was there). */
  const none = async (name: string, reason: string) => {
    const values = {
      domain: null,
      sourceUrl: null,
      mime: null,
      bytes: null,
      etag: null,
      lastModified: null,
      fetchedAt: null,
      notFoundAt: now,
      notFoundReason: reason.slice(0, 200),
      updatedAt: now,
    };
    await database
      .insert(institutionLogos)
      .values({ name, ...values })
      .onConflictDoUpdate({
        target: institutionLogos.name,
        set: values,
        setWhere: eq(institutionLogos.blocked, false),
      });
    report.notFound += 1;
    log(`${name}: no icon (${reason})`);
  };

  for (const { name } of batch) {
    report.looked += 1;
    try {
      const site = await logoSiteFor(name, database);
      if (!site) {
        await none(name, 'no usable domain among the accounts’ confirmed addresses');
        continue;
      }
      const { domain, website } = site;
      const row = byName.get(name);
      if (row?.has && row.domain === domain && row.sourceUrl &&
          (!website || (row.fetchedAt && row.fetchedAt >= ROR_LOGO_DISCOVERY_AT))) {
        const again = await revalidateIcon(row.sourceUrl, domain, row, options.deps);
        if (again.kind === 'unchanged') {
          await database
            .update(institutionLogos)
            .set({ fetchedAt: now, updatedAt: now })
            .where(and(eq(institutionLogos.name, name), eq(institutionLogos.blocked, false)));
          report.found.push(name);
        } else if (again.kind === 'changed') {
          await keep(name, domain, again.icon);
          log(`${name}: icon replaced (${domain})`);
        } else if (again.kind === 'gone') {
          await none(name, again.reason);
        } else {
          report.failed += 1;
          log(`${name}: could not ask ${domain} again (${again.reason}); keeping the icon`);
        }
        continue;
      }
      const result = await discoverIcon(domain, options.deps, website);
      if (result.ok) {
        await keep(name, domain, result.icon);
        log(`${name}: icon from ${domain}`);
      } else if (result.transient) {
        // Nothing answered: nothing is written, so the next run asks again rather than in 30 days.
        report.failed += 1;
        log(`${name}: ${domain} did not answer (${result.reason}); asking again next run`);
      } else {
        await none(name, `${domain}: ${result.reason}`);
      }
    } catch (err) {
      report.failed += 1;
      console.error(`institutions:logos: ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return report;
}
