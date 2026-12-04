/**
 * The links a person puts on their profile (#371): GitHub, ORCID, X, Bluesky, Mastodon, LinkedIn and one website.
 * Pure, so the settings page and the server check them the same way.
 *
 * Each site takes the handle or the id and builds the address itself, so a link is always to that site; a URL is
 * never accepted where a handle is expected. Only the website is a URL, and it must be `https://`. What is stored is
 * the value this returns: trimmed, in the site's own case rule, plain ASCII. Nothing here fetches anything, and
 * nothing is checked with the site: the links are the person's word, and the profile says so ("not verified").
 */

export const LINK_KINDS = ['github', 'orcid', 'x', 'bluesky', 'mastodon', 'linkedin', 'website'] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

export function isLinkKind(kind: string): kind is LinkKind {
  return (LINK_KINDS as readonly string[]).includes(kind);
}

export interface LinkSite {
  label: string;
  /** What a field shows while empty. */
  placeholder: string;
  /** What goes in the field, as one line under it. */
  hint: string;
  /** The most a value may be, after trimming: also the input's `maxLength`. */
  maxLength: number;
}

export const LINK_SITES: Record<LinkKind, LinkSite> = {
  github: {
    label: 'GitHub',
    placeholder: 'octocat',
    hint: 'Your user name, as in github.com/octocat.',
    maxLength: 39,
  },
  orcid: {
    label: 'ORCID',
    placeholder: '0000-0002-1825-0097',
    hint: 'Your ORCID iD: four groups of four digits.',
    maxLength: 19,
  },
  x: { label: 'X', placeholder: 'jack', hint: 'Your user name, without the @.', maxLength: 15 },
  bluesky: {
    label: 'Bluesky',
    placeholder: 'alice.bsky.social',
    hint: 'Your handle, as in alice.bsky.social.',
    maxLength: 253,
  },
  mastodon: {
    label: 'Mastodon',
    placeholder: 'alice@mastodon.social',
    hint: 'Your user name and your server: name@server.',
    maxLength: 318,
  },
  linkedin: {
    label: 'LinkedIn',
    placeholder: 'alice-example-1a2b3c',
    hint: 'The end of your profile address, linkedin.com/in/…',
    maxLength: 100,
  },
  website: {
    label: 'Website',
    placeholder: 'https://example.org',
    hint: 'A full address, starting with https://.',
    maxLength: 200,
  },
};

export type ParsedLink = { ok: true; value: string; url: string } | { ok: false; problem: string };

/** Whether a field was left empty: such a field removes its link. */
export function isBlankLink(input: string | null | undefined): boolean {
  return input === null || input === undefined || input.trim() === '';
}

/**
 * Checks what someone typed for `kind`. On success, `value` is what to store and `url` the address of the link;
 * otherwise `problem` says what is wrong, in a sentence that stands alone.
 */
export function parseProfileLink(kind: LinkKind, input: string): ParsedLink {
  const site = LINK_SITES[kind];
  const bad = (rule: string): ParsedLink => ({ ok: false, problem: `${site.label}: ${rule}` });
  if (typeof input !== 'string') return bad('enter text');
  const typed = input.trim();
  if (typed === '') return bad('enter something, or leave the field empty');
  // Before any pattern runs, so none ever sees a long text. One more than the most, for a leading @.
  if (typed.length > site.maxLength + 1) return bad(`at most ${site.maxLength} characters`);
  // Control characters, the marks that turn text around (U+202E) or hide in it (zero-width, soft hyphen), line and
  // paragraph separators, spaces inside, unassigned and private-use characters. `new URL` would silently drop a tab
  // or a newline, and a right-to-left mark could make a handle read as another one.
  if (/[\p{C}\p{Z}]/u.test(typed)) return bad('no spaces, line breaks or hidden characters');
  const parsed = PARSERS[kind](typed, bad);
  if (!parsed.ok) return parsed;
  if (parsed.value.length > site.maxLength) return bad(`at most ${site.maxLength} characters`);
  return parsed;
}

/**
 * The address a stored link goes to, or `null` if the value is not one `parseProfileLink` would accept (a row that
 * got there some other way): the page then shows no link rather than a wrong one.
 */
export function profileLinkUrl(kind: LinkKind, value: string): string | null {
  const parsed = parseProfileLink(kind, value);
  return parsed.ok ? parsed.url : null;
}

/** What a link shows as its text: the handle, or the website without `https://` and a bare `/`. */
export function profileLinkText(kind: LinkKind, value: string): string {
  switch (kind) {
    case 'x':
    case 'bluesky':
    case 'mastodon':
      return `@${value}`;
    case 'website':
      return value.replace(/^https:\/\//, '').replace(/\/$/, '');
    default:
      return value;
  }
}

type Bad = (rule: string) => ParsedLink;
type Parser = (typed: string, bad: Bad) => ParsedLink;

/** Letters, digits and single hyphens, not at an end. */
const GITHUB = /^(?!-)(?!.*--)(?!.*-$)[A-Za-z0-9-]{1,39}$/;
const X = /^[A-Za-z0-9_]{1,15}$/;
const ORCID = /^\d{4}-\d{4}-\d{4}-\d{3}[\dXx]$/;
const MASTODON_NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,62}[A-Za-z0-9_])?$/;
const LINKEDIN = /^[A-Za-z0-9][A-Za-z0-9-]{1,98}[A-Za-z0-9]$/;

/** One leading `@`, which people type for a handle. */
const withoutAt = (typed: string) => (typed.startsWith('@') ? typed.slice(1) : typed);

/**
 * The check digit of an ORCID iD (ISO 7064 11,2): the iD's last character is computed from the 15 before it, so a
 * mistyped iD is caught.
 */
export function orcidCheckDigit(first15Digits: string): string {
  let total = 0;
  for (const digit of first15Digits) total = (total + Number(digit)) * 2;
  const result = (12 - (total % 11)) % 11;
  return result === 10 ? 'X' : String(result);
}

/** Top-level names that no public site is on: reserved, or for local use (RFC 6761, RFC 7686, the atproto handle rules). */
const RESERVED_TLDS = new Set(['local', 'localhost', 'internal', 'invalid', 'arpa', 'example', 'test', 'onion', 'alt']);

/**
 * A public host name in ASCII (a Unicode name is its `xn--` form here): at least two labels, each up to 63 letters,
 * digits and inner hyphens, at most 253 characters in all, a last label with a letter in it (so no IP address, whatever
 * its spelling) and not a reserved one. The caller lower-cases it first.
 */
export function isPublicHostName(host: string): boolean {
  if (host.length > 253) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return false;
  const tld = labels[labels.length - 1];
  return /^[a-z]/.test(tld) && !RESERVED_TLDS.has(tld);
}

const PARSERS: Record<LinkKind, Parser> = {
  github(typed, bad) {
    const name = withoutAt(typed);
    if (!GITHUB.test(name)) {
      return bad('only the user name, not an address: letters, digits and single hyphens, at most 39 characters');
    }
    return { ok: true, value: name, url: `https://github.com/${name}` };
  },

  orcid(typed, bad) {
    if (!ORCID.test(typed)) return bad('write the iD as four groups of four digits, like 0000-0002-1825-0097');
    const id = typed.toUpperCase();
    if (orcidCheckDigit(id.replace(/-/g, '').slice(0, 15)) !== id.slice(-1)) {
      return bad('the last character does not fit the rest of the iD: check it for a typing mistake');
    }
    return { ok: true, value: id, url: `https://orcid.org/${id}` };
  },

  x(typed, bad) {
    const name = withoutAt(typed);
    if (!X.test(name)) return bad('only the user name, not an address: letters, digits and _, at most 15 characters');
    return { ok: true, value: name, url: `https://x.com/${name}` };
  },

  bluesky(typed, bad) {
    // A handle is a domain name, and these are case-insensitive: stored in lower case, as the network normalises them.
    const handle = withoutAt(typed).toLowerCase();
    if (!isPublicHostName(handle)) {
      return bad('only the handle, not an address: a domain name such as alice.bsky.social');
    }
    return { ok: true, value: handle, url: `https://bsky.app/profile/${handle}` };
  },

  mastodon(typed, bad) {
    const parts = withoutAt(typed).split('@');
    const problem = 'user name and server as name@server, such as alice@mastodon.social';
    if (parts.length !== 2) return bad(problem);
    const [name, server] = [parts[0], parts[1].toLowerCase()];
    if (!MASTODON_NAME.test(name) || !isPublicHostName(server)) return bad(problem);
    return { ok: true, value: `${name}@${server}`, url: `https://${server}/@${name}` };
  },

  linkedin(typed, bad) {
    if (!LINKEDIN.test(typed)) {
      return bad('only the end of the profile address (the part after linkedin.com/in/): letters, digits and hyphens');
    }
    return { ok: true, value: typed, url: `https://www.linkedin.com/in/${typed}` };
  },

  website(typed, bad) {
    const rule = 'a full address starting with https://, on a public site, such as https://example.org';
    // Before the parser, which is lenient: it reads `https:example.com` and `https:\\example.com` as addresses.
    if (!/^https:\/\/[^/]/i.test(typed) || typed.includes('\\')) return bad(rule);
    let url: URL;
    try {
      url = new URL(typed);
    } catch {
      return bad(rule);
    }
    // A user name or password in the address (`https://good.com@evil.com`) or a port is never a person's website.
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return bad(rule);
    if (!isPublicHostName(url.hostname)) return bad(rule);
    url.hash = '';
    return { ok: true, value: url.href, url: url.href };
  },
};
