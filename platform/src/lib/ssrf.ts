/**
 * Keeping the icon fetcher (`server/favicon-fetch.ts`) off our own network: what an address or a host name must not be
 * before the server connects to it. Pure.
 *
 * Two checks, because a host name is only a name. {@link hostRefusal} needs no lookup: it turns away IP literals, in any
 * spelling, `localhost` and names that look internal. {@link isPublicIp} judges an address a lookup returned: private,
 * loopback, link-local, carrier-grade NAT, documentation, multicast, reserved and cloud metadata ranges, IPv4 and IPv6
 * (including IPv4 inside IPv6) are refused. A runtime that cannot look a name up (Cloudflare Workers) relies on the first
 * check and on the platform; see `favicon-fetch.ts`.
 */

/** The four bytes of a dotted IPv4 address, or null. Only the plain `a.b.c.d` form; every other spelling is not one. */
export function parseIPv4(s: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return parts as [number, number, number, number];
}

/** An IPv4 address that is not for the public internet: this host, private, shared, loopback, link-local, test, multicast, reserved. */
function privateV4([a, b, c]: readonly number[]): boolean {
  return (
    a === 0 || // "this network"
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    a === 127 ||
    (a === 169 && b === 254) || // link-local, and the cloud metadata address 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
    (a === 192 && b === 0 && c === 2) || // documentation
    (a === 192 && b === 88 && c === 99) || // 6to4 relay
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224 // multicast, reserved, broadcast
  );
}

/** The eight 16-bit groups of an IPv6 address, or null. Accepts `::` and a dotted IPv4 tail; no zone ids. */
function parseIPv6(s: string): number[] | null {
  if (!/^[0-9a-f:.]+$/i.test(s) || !s.includes(':')) return null;
  let tail: number[] = [];
  let text = s;
  const dot = s.lastIndexOf(':') + 1;
  if (s.slice(dot).includes('.')) {
    const v4 = parseIPv4(s.slice(dot));
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    text = s.slice(0, dot) + '0:0';
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const group = (h: string) => (h === '' ? [] : h.split(':'));
  const head = group(halves[0]);
  const rest = halves.length === 2 ? group(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...rest];
  if (all.length !== 8 || all.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  const groups = all.map((g) => parseInt(g, 16));
  if (tail.length) groups.splice(6, 2, ...tail);
  return groups;
}

/** The IPv4 address held in the last two groups. */
const embedded = (g: number[]): number[] => [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255];

/**
 * Whether an address, as text, is one the public internet routes to. IPv4 in the ranges above is refused; IPv6 only if it
 * is global unicast (`2000::/3`) and not documentation (`2001:db8::/32`) or Teredo (`2001::/32`); IPv4-mapped
 * (`::ffff:a.b.c.d`), NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) addresses are judged by the IPv4 address inside.
 * Anything that is not an address is refused.
 */
export function isPublicIp(ip: string): boolean {
  const text = ip.trim().replace(/^\[|\]$/g, '');
  const v4 = parseIPv4(text);
  if (v4) return !privateV4(v4);
  const g = parseIPv6(text);
  if (!g) return false;
  const [g0, g1, g2, g3, g4, g5] = g;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return !privateV4(embedded(g));
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return !privateV4(embedded(g));
  if (g0 === 0x2002) return !privateV4([g1 >> 8, g1 & 255, g2 >> 8, g2 & 255]);
  if ((g0 & 0xe000) !== 0x2000) return false;
  if (g0 === 0x2001 && (g1 === 0x0db8 || g1 === 0)) return false;
  return true;
}

/** Name endings that mean a private or internal network, or a name that cannot be public. */
const INTERNAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.intranet',
  '.lan',
  '.home',
  '.corp',
  '.private',
  '.localdomain',
  '.home.arpa',
  '.test',
  '.example',
  '.invalid',
  '.onion',
  '.arpa',
];

/**
 * Why a host must not be fetched without a lookup, or null if its name may be tried: an IP literal in any spelling
 * (`127.0.0.1`, `2130706433`, `0x7f.1`, `[::1]`), `localhost`, a name with no dot, a numeric top-level label, an
 * internal suffix, or anything but letters, digits, dots and hyphens.
 */
export function hostRefusal(host: string): string | null {
  const name = host.trim().toLowerCase().replace(/\.$/, '');
  if (name === '') return 'empty host';
  if (name.startsWith('[') || name.includes(':')) return 'IP literal';
  if (!/^[a-z0-9.-]+$/.test(name)) return 'not a plain host name';
  if (name === 'localhost' || INTERNAL_SUFFIXES.some((s) => name.endsWith(s))) return 'internal name';
  const labels = name.split('.');
  if (labels.length < 2) return 'single-label name';
  if (labels.some((l) => l === '')) return 'not a plain host name';
  // A top-level label is never all digits or hex: that is how `127.1`, `2130706433` and `0x7f.0.0.1` spell an address.
  const last = labels[labels.length - 1];
  if (/^\d+$/.test(last) || /^0x[0-9a-f]*$/.test(last)) return 'IP literal';
  return null;
}

/** Whether `host` is `domain` or a name below it: the same site, as far as the registrable domain goes. */
export function isSameSite(host: string, domain: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  const d = domain.trim().toLowerCase().replace(/\.$/, '');
  return h === d || h.endsWith(`.${d}`);
}
