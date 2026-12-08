import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { closestRorDomain, readSuffixRules } from './ror-domain-match';

/**
 * Build `config/institution-domains.json`, the single snapshot used for sign-up
 * eligibility and ROR identity resolution, from public sources:
 *
 * - **swot** (JetBrains, MIT): academic email domains, each added by a
 *   reviewed pull request, since they grant free licences. The backbone.
 *   Domains swot itself lists as abused or stopped are left out, unless
 *   ROR or Hipo also lists them: those lists are about licence fraud, not
 *   whether a domain is an institution's, and they hold hundreds of real
 *   universities (`zju.edu.cn`, `utexas.edu`, `snu.ac.kr`, `hku.hk`, …).
 * - **ROR** (Research Organization Registry, CC0): every active
 *   organisation with a curated `domains` entry, of any type but `company`.
 *   Universities, research institutes, labs, hospitals, agencies: the
 *   places papers come from. ROR's companies include ISPs and mail
 *   providers, so companies come only from the curated list.
 * - **Hipo university-domains-list** (MIT), looser, so only its domains in
 *   an academic namespace (`edu`, `ac`, `edu.xx`, `ac.xx`, …) that only
 *   institutions can register.
 * - **`config/institution-domains.curated.json`**: companies that do
 *   research and institutes the sources miss, plus `exclude`. It wins.
 *
 * Every generated domain must pass two filters: it is not a public suffix
 * (a listed `edu.cn` would admit every Chinese university, and a mistake like
 * it everyone under it), and, unless swot or the curated list vouches for it,
 * it is not a known free-mail domain. Where sources disagree on a name,
 * curated beats ROR beats swot beats Hipo.
 *
 *   npm run institutions:build            # downloads into .cache/, rebuilds
 *   npm run institutions:build -- --offline  # reuse what .cache/ holds
 *   npm run institutions:build -- --preserve-eligibility # retain the current admitted domains and labels
 */

const CACHE = '.cache/institution-sources';
const OUT = 'config/institution-domains.json';
const CURATED = 'config/institution-domains.curated.json';

const SWOT_REPO = 'https://github.com/JetBrains/swot.git';
const HIPO_URL =
  'https://raw.githubusercontent.com/Hipo/university-domains-list/master/world_universities_and_domains.json';
// ROR's data dump, newest version (the concept record's; the community search times out).
const ROR_LATEST = 'https://zenodo.org/api/records/6347574/versions/latest';
const PSL_URL = 'https://publicsuffix.org/list/public_suffix_list.dat';
const FREEMAIL_URL = 'https://raw.githubusercontent.com/Kikobeats/free-email-domains/master/domains.json';

/**
 * Second-level labels countries use as registries (`ac.cd`, `co.cu`,
 * `edu.na`). The Public Suffix List misses some; a source that lists one as
 * an institution's domain would admit everyone registered under it.
 */
const REGISTRY_LABELS = new Set([
  'ac',
  'co',
  'com',
  'edu',
  'go',
  'gob',
  'gov',
  'mil',
  'ne',
  'net',
  'or',
  'org',
  'sch',
  'school',
]);

/** Namespaces only institutions can register in; see Hipo above. */
const ACADEMIC_LABELS = new Set(['edu', 'ac']);

const offline = process.argv.includes('--offline');

/** Zenodo refuses Node's default user agent with a 403 page. */
const HEADERS = { 'user-agent': 'proofexchange-institutions-build' };

type Source = 'curated' | 'ror' | 'swot' | 'hipo';
const PRIORITY: Record<Source, number> = { curated: 0, ror: 1, swot: 2, hipo: 3 };

function normalise(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
}

async function download(url: string, file: string): Promise<string> {
  const path = join(CACHE, file);
  if (offline && existsSync(path)) return path;
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  writeFileSync(path, Buffer.from(await res.arrayBuffer()));
  return path;
}

function swot(): { domains: Map<string, string>; bad: Set<string>; version: string } {
  const dir = join(CACHE, 'swot');
  if (!existsSync(dir)) execFileSync('git', ['clone', '--quiet', '--depth', '1', SWOT_REPO, dir]);
  else if (!offline) execFileSync('git', ['-C', dir, 'pull', '--quiet', '--ff-only']);
  const version = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const root = join(dir, 'lib/domains');
  const lines = (file: string) => readFileSync(join(root, file), 'utf8').split('\n').map(normalise).filter(Boolean);
  const bad = new Set([...lines('abused.txt'), ...lines('stoplist.txt')]);

  // lib/domains/edu/mit.txt is mit.edu; its first line is the name.
  const domains = new Map<string, string>();
  const walk = (at: string) => {
    for (const entry of readdirSync(at)) {
      const path = join(at, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (at !== root && entry.endsWith('.txt')) {
        const domain = relative(root, path).slice(0, -4).split(sep).reverse().join('.');
        const name = readFileSync(path, 'utf8').split('\n')[0].trim();
        if (name) domains.set(normalise(domain), name);
      }
    }
  };
  walk(root);
  return { domains, bad, version: `JetBrains/swot@${version.slice(0, 12)}` };
}

interface RorOrg {
  id: string;
  links?: { type: string; value: string }[];
  status: string;
  types: string[];
  domains?: string[];
  names: { value: string; types: string[] }[];
  relationships?: { type: string }[];
}

async function ror() {
  let file = readdirSync(CACHE).find((f) => f.endsWith('-ror-data.json'));
  if (!offline || !file) {
    const record = (await (await fetch(ROR_LATEST, { headers: HEADERS })).json()) as {
      files: { key: string; links: { self: string } }[];
    };
    const zip = record.files.find((f) => f.key.endsWith('.zip'));
    if (!zip) throw new Error('no ROR data zip on Zenodo');
    file = zip.key.replace(/\.zip$/, '.json');
    if (!existsSync(join(CACHE, file))) {
      const path = await download(zip.links.self, zip.key);
      execFileSync('unzip', ['-oq', path, file, '-d', CACHE]);
    }
  }
  const orgs = JSON.parse(readFileSync(join(CACHE, file), 'utf8')) as RorOrg[];

  // A domain several organisations claim (a university and its institutes)
  // takes the name of the top of the tree: no parent, then the shortest name.
  const claims = new Map<string, { name: string; rank: number }>();
  const records = new Map<string, RorOrg | null>();
  for (const org of orgs) {
    const eligible = org.status === 'active' && !org.types.includes('company');
    const name = org.names.find((n) => n.types.includes('ror_display'))?.value;
    const rank = (org.relationships?.some((r) => r.type === 'parent') ? 1e6 : 0) + (name?.length ?? 0);
    for (const d of org.domains ?? []) {
      const domain = normalise(d);
      records.set(domain, !eligible || !name || records.has(domain) ? null : org);
      if (!eligible || !name) continue;
      const held = claims.get(domain);
      if (!held || rank < held.rank) claims.set(domain, { name, rank });
    }
  }
  const domains = new Map([...claims].map(([d, c]) => [d, c.name]));
  return { domains, records, version: `ROR ${file.replace(/-ror-data\.json$/, '')}` };
}

async function hipo() {
  const path = await download(HIPO_URL, 'hipo.json');
  const data = readFileSync(path);
  const list = JSON.parse(data.toString('utf8')) as { name: string; domains: string[] }[];
  const domains = new Map<string, string>();
  for (const u of list) {
    for (const d of u.domains) {
      const domain = normalise(d);
      const labels = domain.split('.');
      // mit.edu, x.ac.uk, x.edu.cn; not x.gov.au or x.com.
      const academic = labels.at(-1) === 'edu' || (labels.length > 2 && ACADEMIC_LABELS.has(labels.at(-2)!));
      if (academic) domains.set(domain, u.name);
    }
  }
  const digest = createHash('sha256').update(data).digest('hex');
  return { domains, version: `Hipo/university-domains-list sha256:${digest}` };
}

async function publicSuffixes(): Promise<Set<string>> {
  const path = await download(PSL_URL, 'public_suffix_list.dat');
  return readSuffixRules(readFileSync(path, 'utf8'));
}

async function freemail(): Promise<Set<string>> {
  const path = await download(FREEMAIL_URL, 'freemail.json');
  return new Set((JSON.parse(readFileSync(path, 'utf8')) as string[]).map(normalise));
}

/** Resolve each admitted domain using official ROR claims and Public Suffix List boundaries. */
function buildRorIndex(
  domains: Record<string, string>,
  registry: Awaited<ReturnType<typeof ror>>,
  suffixes: ReadonlySet<string>,
) {
  const nameKey = (name: string) => name.normalize('NFKC').trim().toLowerCase();
  const byDomain: Record<string, string | null> = {};
  const records: Record<string, { name: string | null; website: string | null }> = {};
  const index = (domain: string) => {
    const org = closestRorDomain(domain, suffixes, registry.records);
    if (!org) {
      // Preserve exact blocks so a separately registered but ineligible child cannot inherit a parent's logo.
      if (registry.records.has(domain)) byDomain[domain] = null;
      return;
    }
    const id = org.id.replace('https://ror.org/', '');
    if (!records[id]) {
      const canonical = org.names.find((n) => n.types.includes('ror_display'))!;
      const value = org.links?.find((link) => link.type === 'website')?.value;
      let website: string | null = null;
      if (value) {
        try {
          const url = new URL(value);
          if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.port && !url.username && !url.password) {
            url.protocol = 'https:';
            url.hash = '';
            website = url.toString();
          }
        } catch {
          // A malformed registry link is unavailable for icon discovery.
        }
      }
      records[id] = { name: canonical.value, website };
    }
    byDomain[domain] = id;
  };
  for (const domain of Object.keys(domains)) index(domain);

  // A new ROR record under an already-admitted domain may be more specific than the old allowlist.
  // Include its exact claim without expanding email eligibility.
  for (const domain of registry.records.keys()) {
    if (Object.hasOwn(domains, domain)) continue;
    const labels = domain.split('.');
    if (labels.some((_, i) => i > 0 && Object.hasOwn(domains, labels.slice(i).join('.')))) index(domain);
  }

  // Account groups still use names. Avoid assigning the same name to different ROR identities,
  // or taking over a name that an unmatched allowlist entry already uses.
  const owners = new Map<string, Set<string>>();
  const claim = (name: string, id: string) => {
    const key = nameKey(name);
    const ids = owners.get(key) ?? new Set<string>();
    ids.add(id);
    owners.set(key, ids);
  };
  for (const [domain, name] of Object.entries(domains)) claim(name, byDomain[domain] ?? '');
  for (const [id, record] of Object.entries(records)) if (record.name) claim(record.name, id);
  for (const record of Object.values(records)) {
    if (record.name && owners.get(nameKey(record.name))!.size > 1) record.name = null;
  }

  return { byDomain, records };
}

async function main() {
  mkdirSync(CACHE, { recursive: true });
  const curated = JSON.parse(readFileSync(CURATED, 'utf8')) as {
    domains: Record<string, string>;
    exclude: string[];
  };
  const [sw, rr, hp, psl, free] = [swot(), await ror(), await hipo(), await publicSuffixes(), await freemail()];

  const exclude = new Set(curated.exclude.map(normalise));
  // swot's abused and stoplisted domains, less those another source vouches for.
  const blocked = new Set([...sw.bad].filter((d) => !rr.domains.has(d) && !hp.domains.has(d)));
  const under = (domain: string, set: Set<string>) => {
    const labels = domain.split('.');
    return labels.some((_, i) => set.has(labels.slice(i).join('.')));
  };

  const picked = new Map<string, { name: string; source: Source }>();
  const dropped: Record<string, number> = {
    publicSuffix: 0,
    registry: 0,
    freemail: 0,
    swotAbused: 0,
    excluded: 0,
    malformed: 0,
  };
  const offer = (domain: string, name: string, source: Source) => {
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return void dropped.malformed++;
    if (under(domain, exclude)) return void dropped.excluded++;
    if (source !== 'curated') {
      const labels = domain.split('.');
      if (psl.has(domain) || psl.has('!' + domain) || psl.has(`*.${labels.slice(1).join('.')}`)) return void dropped.publicSuffix++;
      if (labels.length === 2 && labels[1].length === 2 && REGISTRY_LABELS.has(labels[0]))
        return void dropped.registry++;
      if (under(domain, blocked)) return void dropped.swotAbused++;
      if (source !== 'swot' && free.has(domain) && !sw.domains.has(domain)) return void dropped.freemail++;
    }
    const held = picked.get(domain);
    if (!held || PRIORITY[source] < PRIORITY[held.source]) picked.set(domain, { name: name.trim(), source });
  };

  for (const [d, n] of Object.entries(curated.domains)) offer(normalise(d), n, 'curated');
  for (const [d, n] of rr.domains) offer(d, n, 'ror');
  for (const [d, n] of sw.domains) offer(d, n, 'swot');
  for (const [d, n] of hp.domains) offer(d, n, 'hipo');

  const sources = [sw.version, rr.version, hp.version, CURATED];
  const preserve = process.argv.includes('--preserve-eligibility');
  const current = preserve
    ? JSON.parse(readFileSync(OUT, 'utf8')) as {
        sources: string[];
        eligibilityBaseline?: string[];
        domains: Record<string, string | readonly [name: string, source: string, rorId?: string]>;
      }
    : null;
  const labels = current
    ? Object.entries(current.domains).map(([domain, entry]) => [domain, typeof entry === 'string' ? entry : entry[0]] as const)
    : [...picked].map(([domain, { name }]) => [domain, name] as const);
  labels.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const { byDomain, records } = buildRorIndex(Object.fromEntries(labels), rr, psl);

  const domains = Object.fromEntries(labels.map(([domain, name]) => {
    const source = picked.get(domain)?.source ?? 'legacy';
    const rorId = byDomain[domain];
    return [domain, rorId ? [name, source, rorId] : [name, source]];
  }));
  const rorSubdomains = Object.fromEntries(
    Object.entries(byDomain).filter(([domain]) => !Object.hasOwn(domains, domain)),
  );
  const out = {
    about: `Generated by scripts/build-institution-domains.ts; do not edit. Change ${CURATED} and rebuild.`,
    sources,
    ...(current ? { eligibilityBaseline: current.eligibilityBaseline ?? current.sources } : {}),
    domains,
    rorSubdomains,
    rorRecords: records,
  };
  const sections = Object.entries(out).map(([key, value]) => {
    const prefix = ` ${JSON.stringify(key)}: `;
    if (typeof value === 'string' || Array.isArray(value)) return prefix + JSON.stringify(value);
    const rows = Object.entries(value).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
    return `${prefix}{\n${rows.join(',\n')}\n }`;
  });
  writeFileSync(OUT, `{\n${sections.join(',\n')}\n}\n`);
  console.log(`${OUT}: ${labels.length} admitted domains, ${Object.keys(records).length} ROR records`, { dropped });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
