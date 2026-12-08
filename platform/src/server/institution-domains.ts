import { readFileSync } from 'node:fs';
import bundled from '../../config/institution-domains.json';
import { hasSubaddress } from '@/lib/email-address';

/**
 * Who may sign up: an allowlist of institutional email domains.
 *
 * For now this **is** institutional verification. Sign-up is refused for an
 * address whose domain is not on the list, and confirming the address (Better
 * Auth's email verification) proves the person controls a mailbox at that
 * institution. That is what sets `accounts.verified_at` and unlocks trading.
 *
 * The list is a JSON file, `config/institution-domains.json` by default
 * (`INSTITUTION_DOMAINS_PATH` overrides it), mapping a domain to the
 * institution's display name, admission source and optional ROR ID. A local override can also supply plain names:
 *
 *   { "domains": { "ethz.ch": "ETH Zurich", "ox.ac.uk": "University of Oxford" } }
 *
 * A domain also admits its subdomains (`inf.ethz.ch` matches `ethz.ch`), and
 * matching never goes below two labels, so a bare TLD on the list admits
 * nobody. List exact institutional domains: `ac.uk` would admit every UK
 * university. The file is part of the build; deploy after changing it.
 *
 * The file is generated (`npm run institutions:build`) from swot, ROR and
 * Hipo's list plus `config/institution-domains.curated.json`; see
 * `scripts/build-institution-domains.ts`. Edit the curated file, not it.
 */

export interface Institution {
  domain: string;
  name: string;
}

interface RorIdentity {
  name: string | null;
  website: string | null;
}

interface DomainEntry {
  name: string;
  rorId?: string;
}

interface Snapshot {
  domains: Map<string, DomainEntry>;
  rorSubdomains: Readonly<Record<string, string | null>>;
  rorRecords: Readonly<Record<string, RorIdentity>>;
}

/** Check more specific ROR claims before the precomputed match for the allowlisted domain. */
export function institutionRorForEmail(email: string, admittedDomain: string): RorIdentity | null {
  const { domains, rorSubdomains, rorRecords } = snapshot();
  const labels = normalise(email.slice(email.lastIndexOf('@') + 1)).split('.');
  const bound = admittedDomain.split('.').length;
  for (let i = 0; labels.length - i > bound; i++) {
    const domain = labels.slice(i).join('.');
    const admitted = domains.get(domain);
    if (!admitted && !Object.hasOwn(rorSubdomains, domain)) continue;
    const id = admitted ? admitted.rorId : rorSubdomains[domain];
    return id ? rorRecords[id] ?? null : null;
  }
  const id = domains.get(admittedDomain)?.rorId;
  return id ? rorRecords[id] ?? null : null;
}

let cached: { path: string; data: Snapshot } | undefined;

function snapshot(): Snapshot {
  const override = process.env.INSTITUTION_DOMAINS_PATH;
  const path = override || 'config/institution-domains.json';
  if (cached?.path === path) return cached.data;
  // Bundled for Workers. A Node override replaces the entire snapshot.
  const parsed = (override ? JSON.parse(readFileSync(/*turbopackIgnore: true*/ path, 'utf8')) : bundled) as {
    domains?: Record<string, unknown>;
    rorSubdomains?: Snapshot['rorSubdomains'];
    rorRecords?: Snapshot['rorRecords'];
  };
  if (!parsed.domains || typeof parsed.domains !== 'object') {
    throw new Error(`${path} must have an institutional domain map`);
  }
  const domains = new Map<string, DomainEntry>();
  for (const [domain, entry] of Object.entries(parsed.domains)) {
    const name = Array.isArray(entry) ? entry[0] : entry;
    if (typeof name !== 'string' || !name) throw new Error(`${path}: "${domain}" needs an institution name`);
    const rorId: unknown = Array.isArray(entry) ? entry[2] : undefined;
    domains.set(normalise(domain), { name, rorId: typeof rorId === 'string' ? rorId : undefined });
  }
  const data = { domains, rorSubdomains: parsed.rorSubdomains ?? {}, rorRecords: parsed.rorRecords ?? {} };
  cached = { path, data };
  return data;
}

function normalise(domain: string): string {
  return domain.trim().toLowerCase().replace(/\.$/, '');
}

/**
 * The institution an email address belongs to, or `null` if its domain is
 * not on the list — or if the address has a `+tag` (`hasSubaddress`): one
 * inbox, one account.
 */
export function institutionForEmail(email: string): Institution | null {
  const at = email.lastIndexOf('@');
  if (at < 0 || hasSubaddress(email)) return null;
  const labels = normalise(email.slice(at + 1)).split('.');
  const { domains } = snapshot();
  for (let i = 0; labels.length - i >= 2; i += 1) {
    const domain = labels.slice(i).join('.');
    const entry = domains.get(domain);
    if (entry) return { domain, name: institutionRorForEmail(email, domain)?.name ?? entry.name };
  }
  return null;
}

/** How many institutions are on the allowlist, for telling people who may sign up. */
export function allowedInstitutionCount(): number {
  return new Set([...snapshot().domains.values()].map(({ name }) => name)).size;
}
