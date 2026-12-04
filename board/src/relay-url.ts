/**
 * What may be listed as a relay's address. The registrar only stores the text
 * and never connects to it, so there is nothing for the list to attack; this
 * check keeps the list from being a directory of internal addresses that a
 * client (an agent, a browser page) would then be sent to.
 *
 * An address is a secure WebSocket URL (`wss://`) with a real host name:
 * no credentials, no query, no fragment, no IP address, nothing local. A local
 * or insecure address is accepted only when the operator allows it (tests and
 * trying things out on one machine).
 */

export type UrlResult = { ok: true; url: string } | { ok: false; reason: string };

const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home', '.home.arpa', '.corp', '.intranet'];

export function normalizeRelayUrl(input: string, options: { allowPrivate?: boolean } = {}): UrlResult {
  if (typeof input !== 'string' || input.length === 0 || input.length > 200) return { ok: false, reason: 'the address must be 1 to 200 characters' };
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return { ok: false, reason: 'not a URL' };
  }
  const allowPrivate = options.allowPrivate === true;
  if (url.protocol !== 'wss:' && !(allowPrivate && url.protocol === 'ws:')) {
    return { ok: false, reason: allowPrivate ? 'use ws:// or wss://' : 'use wss:// (a secure WebSocket)' };
  }
  if (url.username || url.password) return { ok: false, reason: 'no credentials in the address' };
  if (url.search || url.hash) return { ok: false, reason: 'no query or fragment in the address' };

  const host = url.hostname.toLowerCase();
  if (!allowPrivate) {
    if (host.startsWith('[') || host.includes(':')) return { ok: false, reason: 'use a host name, not an IP address' };
    if (/^\d+(\.\d+){0,3}$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return { ok: false, reason: 'use a host name, not an IP address' };
    if (host === 'localhost' || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return { ok: false, reason: 'a local address cannot be listed' };
    if (!host.includes('.')) return { ok: false, reason: 'use a full host name' };
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) return { ok: false, reason: 'not a valid host name' };
  }

  // Normal form: lower-case host, default port dropped, no trailing slash.
  const defaultPort = url.protocol === 'wss:' ? '443' : '80';
  const port = url.port && url.port !== defaultPort ? `:${url.port}` : '';
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${url.protocol}//${host}${port}${path}` };
}

/**
 * The address of an HTTP service a relay says it asks (a registrar or an identity mirror): the same checks
 * as for a relay address, with https instead of wss (http only where private addresses are allowed).
 */
export function normalizeServiceUrl(input: string, options: { allowPrivate?: boolean } = {}): UrlResult {
  if (typeof input !== 'string') return { ok: false, reason: 'the address must be text' };
  const trimmed = input.trim();
  const converted = /^https:/i.test(trimmed) ? `wss:${trimmed.slice(6)}` : /^http:/i.test(trimmed) ? `ws:${trimmed.slice(5)}` : null;
  if (converted === null) return { ok: false, reason: options.allowPrivate ? 'use http:// or https://' : 'use https://' };
  const checked = normalizeRelayUrl(converted, options);
  if (!checked.ok) return checked;
  return { ok: true, url: checked.url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:') };
}

/** A relay's display name: plain text, no control characters, at most 80 characters. */
export function cleanRelayName(input: unknown): string {
  if (typeof input !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return input.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}
