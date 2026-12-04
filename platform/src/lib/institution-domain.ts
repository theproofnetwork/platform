/**
 * Which website an institution's icon is taken from: the domain its accounts' confirmed addresses share. Pure and
 * client-safe; `server/institution-logos.ts` reads the addresses and calls this.
 *
 * Only the chosen domain is ever kept: not an address, not who has one, not how many.
 */

/**
 * Second-level labels that are part of a country's public suffix: `ac` in `ox.ac.uk`, `edu` in `anu.edu.au`. After one
 * of these under a two-letter country code the registrable domain has three labels, not two. A short list in place of
 * the whole public suffix list: a wrong guess only means an icon is looked for on a wrong site, which finds none.
 */
const SECOND_LEVELS: ReadonlySet<string> = new Set([
  'ac',
  'co',
  'com',
  'edu',
  'gov',
  'org',
  'net',
  'or',
  'ne',
  'go',
  'gv',
  'ed',
  'sch',
  'mil',
  'nom',
  'ltd',
  'plc',
  'nhs',
  'res',
  'id',
]);

/** Suffixes where anyone can register a name below, so the owner's domain has one label more: `uni.github.io`. */
const SHARED_SUFFIXES: ReadonlySet<string> = new Set([
  'github.io',
  'gitlab.io',
  'blogspot.com',
  'herokuapp.com',
  'pages.dev',
  'workers.dev',
  'vercel.app',
  'netlify.app',
  'appspot.com',
  'web.app',
  'firebaseapp.com',
  'azurewebsites.net',
  'cloudfront.net',
  'wordpress.com',
  'weebly.com',
  'wixsite.com',
]);

/**
 * The registrable domain of a host: `cs.ox.ac.uk` and `ox.ac.uk` both give `ox.ac.uk`, `inf.ethz.ch` gives `ethz.ch`.
 * `null` for something that is not a name (an IP address, a single label, an empty string or what no domain can be).
 * `listed` is asked first, longest name first: a domain the institutions' allowlist names is the institution's own
 * (`server/institution-domains.ts`), wherever the suffix rule would cut.
 */
export function registrableDomain(host: string, listed?: (domain: string) => boolean): string | null {
  let name = host.trim().toLowerCase().replace(/\.$/, '');
  if (name === '' || /[/@:?#\s]/.test(name)) return null;
  try {
    name = new URL(`https://${name}`).hostname;
  } catch {
    return null;
  }
  if (!/^[a-z0-9.-]+$/.test(name) || /^[\d.]+$/.test(name)) return null;
  const labels = name.split('.');
  if (labels.length < 2 || labels.some((l) => l === '' || l.startsWith('-') || l.endsWith('-'))) return null;
  for (let i = 0; labels.length - i >= 2; i++) {
    const candidate = labels.slice(i).join('.');
    if (listed?.(candidate)) return candidate;
  }
  const take = (n: number) => labels.slice(-n).join('.');
  if (SHARED_SUFFIXES.has(take(2)) && labels.length >= 3) return take(3);
  const last = labels[labels.length - 1];
  if (labels.length >= 3 && last.length === 2 && SECOND_LEVELS.has(labels[labels.length - 2])) return take(3);
  return take(2);
}

/** Providers whose first label is the whole mark: `yahoo.com`, `yahoo.co.uk`, `gmx.de`, `hotmail.fr`. */
const MAIL_BRANDS: ReadonlySet<string> = new Set([
  'yahoo',
  'ymail',
  'rocketmail',
  'gmx',
  'hotmail',
  'outlook',
  'live',
  'msn',
  'yandex',
  'gmail',
  'googlemail',
  'icloud',
  'protonmail',
  'proton',
  'zoho',
  'aol',
]);

/** Free-mail and other generic providers: an address there says nothing about an institution. */
const GENERIC_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'proton.me',
  'protonmail.com',
  'protonmail.ch',
  'pm.me',
  'yahoo.com',
  'ymail.com',
  'gmx.com',
  'gmx.net',
  'gmx.de',
  'gmx.at',
  'gmx.ch',
  'web.de',
  'aol.com',
  'qq.com',
  '163.com',
  '126.com',
  'sina.com',
  'foxmail.com',
  'yandex.com',
  'yandex.ru',
  'mail.ru',
  'mail.com',
  'zoho.com',
  'fastmail.com',
  'fastmail.fm',
  'tutanota.com',
  'tuta.io',
  'hey.com',
  'freenet.de',
  't-online.de',
  'bluewin.ch',
  'orange.fr',
  'free.fr',
  'wanadoo.fr',
  'laposte.net',
  'libero.it',
  'naver.com',
  'daum.net',
]);

/** Whether a registrable domain is a free-mail or generic provider. */
export function isGenericDomain(domain: string): boolean {
  if (GENERIC_DOMAINS.has(domain)) return true;
  // `yahoo.co.uk`, `hotmail.fr`, `gmx.at`: the provider's name under any country suffix. Not under an academic one
  // (`live.ac.uk` is somebody's university).
  const [brand, ...rest] = domain.split('.');
  const commercial = ['co', 'com', 'net', 'org', 'ne', 'or'];
  return MAIL_BRANDS.has(brand) && (rest.length === 1 || (rest.length === 2 && commercial.includes(rest[0])));
}

/** The domain with the most accounts needs at least this many different accounts. */
export const MIN_ACCOUNTS_FOR_DOMAIN = 2;

/**
 * The domain to take an institution's icon from, or `null`: the registrable domain most of its accounts' confirmed
 * addresses share, when at least {@link MIN_ACCOUNTS_FOR_DOMAIN} different accounts have it and no other domain ties.
 * So one person who types a well-known name and signs up from a domain they control cannot put an icon on it.
 *
 * Free-mail providers and the platform's own domains (`own`) never count. `listed` names the institution's domain for
 * an address, as the sign-up allowlist does. Each account counts once, however many addresses it had. Accounts that
 * hide their institution count: this reads addresses, never who shows what.
 */
export function chooseInstitutionDomain(
  addresses: readonly { accountId: string; email: string }[],
  options: { own?: readonly string[]; listed?: (email: string) => string | null } = {},
): string | null {
  const own = new Set((options.own ?? []).map((d) => d.toLowerCase()));
  const by = new Map<string, Set<string>>();
  for (const { accountId, email } of addresses) {
    const at = email.lastIndexOf('@');
    if (at < 1) continue;
    const domain = options.listed?.(email) ?? registrableDomain(email.slice(at + 1));
    if (!domain || isGenericDomain(domain) || own.has(domain)) continue;
    const ids = by.get(domain) ?? new Set<string>();
    ids.add(accountId);
    by.set(domain, ids);
  }
  const ranked = [...by.entries()].map(([domain, ids]) => ({ domain, n: ids.size })).sort((a, b) => b.n - a.n);
  const [first, second] = ranked;
  if (!first || first.n < MIN_ACCOUNTS_FOR_DOMAIN || second?.n === first.n) return null;
  return first.domain;
}
