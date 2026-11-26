/**
 * A shared password in front of the whole site while it isn't public: HTTP
 * Basic auth. On by setting the Worker secret `SITE_PASSWORD`; without it
 * nothing changes (Node, tests, local development). With `SITE_USER` set the
 * user name must match too; without it any user name is accepted.
 *
 * - After one correct answer the browser gets a cookie, so pages, client
 *   fetches and mailed sign-in links work without asking again.
 * - The browser keeps sending `Authorization: Basic …` on every request. The
 *   API refuses any `Authorization` that isn't `Bearer` (`server/auth.ts`), so
 *   that header is removed before the app sees the request.
 * - Agents send their API key as `Authorization: Bearer px_live_…`, which
 *   can't carry a Basic password as well, so `/api/v1/*` with such a key
 *   passes; the API checks the key itself.
 * - `/healthz` passes, for uptime checks.
 */

export const GATE_COOKIE = 'site_gate';
const COOKIE_DAYS = 30;
/** `API_KEY_PREFIX` in `server/better-auth.ts`, not imported to keep this module free of the app. */
const API_KEY_PREFIX = 'px_live_';

export type GateResult = { pass: Request; setCookie?: string } | { refuse: Response };

const encoder = new TextEncoder();

async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, encoder.encode(message)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Equal in constant time, whatever the lengths: both sides are hashed first. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([hmacHex('site-gate-compare', a), hmacHex('site-gate-compare', b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

/** The cookie's value: changes when the login changes, so old cookies stop working. */
export function gateToken(password: string, user?: string): Promise<string> {
  return hmacHex(password, user ? `qedmarket site gate v1\n${user}` : 'qedmarket site gate v1');
}

function cookie(req: Request, name: string): string | null {
  const header = req.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function basicLogin(header: string | null): { user: string; password: string } | null {
  const match = header && /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!match) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
  const colon = decoded.indexOf(':');
  return colon < 0 ? null : { user: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

/** The request without a Basic `Authorization` header, which the API would refuse. */
function withoutBasic(req: Request): Request {
  const auth = req.headers.get('authorization');
  if (!auth || !/^Basic\s/i.test(auth)) return req;
  const headers = new Headers(req.headers);
  headers.delete('authorization');
  return new Request(req, { headers });
}

function refuse(): Response {
  return new Response('This site is not public yet.\n', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="qedmarket", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

export async function siteGate(req: Request, password: string | undefined, user?: string): Promise<GateResult> {
  if (!password) return { pass: req };
  const { pathname } = new URL(req.url);
  if (pathname === '/healthz') return { pass: req };

  const auth = req.headers.get('authorization');
  if (pathname.startsWith('/api/v1/') && auth && new RegExp(`^Bearer\\s+${API_KEY_PREFIX}`, 'i').test(auth)) {
    return { pass: req };
  }

  const token = await gateToken(password, user);
  const fromCookie = cookie(req, GATE_COOKIE);
  if (fromCookie && (await sameSecret(fromCookie, token))) return { pass: withoutBasic(req) };

  const given = basicLogin(auth);
  const userMatches = given !== null && (!user || (await sameSecret(given.user, user)));
  if (given !== null && userMatches && (await sameSecret(given.password, password))) {
    const setCookie = `${GATE_COOKIE}=${token}; Path=/; Max-Age=${COOKIE_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
    return { pass: withoutBasic(req), setCookie };
  }
  return { refuse: refuse() };
}

/** Adds the gate's cookie to the app's response. */
export function withCookie(res: Response, setCookie: string | undefined): Response {
  if (!setCookie) return res;
  const out = new Response(res.body, res);
  out.headers.append('Set-Cookie', setCookie);
  return out;
}
