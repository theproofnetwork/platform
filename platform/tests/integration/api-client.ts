import { randomUUID } from 'node:crypto';
import { getDb } from '@/db';
import { user } from '@/db/auth-schema';
import { ensureAccountForUser } from '@/server/accounts';
import { MAIL_LINK_TARGETS, SIGN_IN_LINK_PATH } from '@/lib/links';
import { mintToken, type TokenScope } from '@/server/tokens';
import * as authRoute from '@/app/api/auth/[...all]/route';

const ORIGIN = 'http://test.local';

/**
 * Calls the real route modules under `src/app/api/v1` with real `Request`s and
 * returns real `Response`s, without starting a server. The route is found by
 * matching the URL path against the file system's `[param]` segments.
 */

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;

const ROUTES = [
  'version',
  'stats',
  'openapi.json',
  'verifiers',
  'verifiers/[id]',
  'verifiers/[id]/block',
  'verifiers/[id]/deprecate',
  'verifiers/[id]/official',
  'verifiers/[id]/images/retry',
  'markets',
  'markets/[id]',
  'markets/[id]/quote',
  'markets/[id]/orders',
  'markets/[id]/limit-orders',
  'markets/[id]/book',
  'limit-orders/[id]',
  'markets/[id]/holders',
  'markets/[id]/submissions',
  'markets/[id]/pause',
  'markets/[id]/resume',
  'markets/[id]/void',
  'markets/[id]/void/preview',
  'challenges/[id]/block',
  'pending-markets/[id]',
  'comments',
  'comments/[id]',
  'trades/[id]',
  'problems/[id]',
  'problems/[id]/comments',
  'problems/[id]/follow',
  'problems/[id]/submissions',
  'problems/[id]/tags',
  'tags',
  'comments/[id]/replies',
  'comments/[id]/thread',
  'comments/[id]/reaction',
  'comments/[id]/vote',
  'accounts',
  'accounts/[handle]',
  'accounts/[handle]/comments',
  'accounts/[handle]/positions',
  'accounts/[handle]/activity',
  'accounts/[handle]/ban',
  'handles/[handle]',
  'submissions/[id]',
  'submissions/[id]/evidence',
  'submissions/[id]/source',
  'submissions/[id]/source/file',
  'submissions/[id]/source/archive',
  'challenges/[id]/source',
  'challenges/[id]/source/file',
  'challenges/[id]/source/archive',
  'submissions/[id]/retry',
  'submissions/[id]/give-up',
  'exports',
  'me',
  'me/mentions',
  'me/positions',
  'me/orders',
  'me/limit-orders',
  'me/transfers',
  'me/settlements',
  'me/submissions',
  'me/pending-markets',
  'me/tokens',
  'me/tokens/[id]',
  'me/password',
  'me/handle',
  'me/delete',
  'me/terms',
  'me/agent-code',
  'mail/unsubscribe',
  'onboarding',
  'agent/code',
  'agent/token',
  'agent/link',
  'agent/link/token',
  'agent/link/answer',
  'ranking',
  'ranking/institutions',
  'institutions',
  'institutions/[name]',
  'problems/[id]/forecast',
  'markets/[id]/history',
  'admin/invites',
  'admin/invites/[id]/revoke',
  'admin/comments/[id]',
  'admin/institution-logos/[name]',
  'admin/settings',
  'admin/book-fade',
  'admin/book-fade/[id]',
  'admin/markets/migrate-to-book',
];

export const ROUTE_FILES = ROUTES;

function match(path: string): { route: string; params: Record<string, string> } | null {
  const parts = path.split('/').filter(Boolean);
  for (const route of ROUTES) {
    const segs = route.split('/');
    if (segs.length !== parts.length) continue;
    const params: Record<string, string> = {};
    if (
      segs.every((s, i) => {
        const p = /^\[(\w+)\]$/.exec(s);
        if (p) {
          params[p[1]] = decodeURIComponent(parts[i]);
          return true;
        }
        return s === parts[i];
      })
    ) {
      return { route, params };
    }
  }
  return null;
}

export interface ApiResult {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bodies are checked field by field
  body: any;
  headers: Headers;
}

export async function api(
  method: string,
  path: string,
  opts: { token?: string; cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<ApiResult> {
  const url = new URL(`${ORIGIN}/api/v1${path}`);
  const found = match(url.pathname.replace(/^\/api\/v1/, ''));
  if (!found) throw new Error(`no route for ${path}`);
  const mod = (await import(/* @vite-ignore */ `@/app/api/v1/${found.route}/route`)) as Record<string, Handler>;
  const handler = mod[method];
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.cookie) {
    headers.cookie = opts.cookie;
    headers.origin = ORIGIN;
  }
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const req = new Request(url, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const res = await handler(req, { params: Promise.resolve(found.params) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

/** A person with a trader account and an API token, as an agent would hold it. */
export async function personWithToken(name: string, scopes: TokenScope[] = ['read', 'trade']) {
  const id = randomUUID();
  await getDb()
    .insert(user)
    .values({ id, name, email: `${name}@example.org`, emailVerified: true });
  const account = await ensureAccountForUser({ id, name, email: `${name}@example.org` });
  const { token } = await mintToken({ account, name: `${name}'s agent`, scopes });
  return { account, token };
}

/** The Better Auth path a mailed link opens: our landing page's `?to=`, or a reset link as it is. */
export function authPathOf(link: URL): string {
  // A password-reset link is Better Auth's own: its GET only checks the token.
  if (link.pathname.startsWith('/api/auth/reset-password/')) return link.pathname.replace(/^\/api\/auth/, '');
  if (link.pathname !== SIGN_IN_LINK_PATH) throw new Error(`not a mailed auth link: ${link}`);
  const to = link.searchParams.get('to') === 'confirm' ? 'confirm' : 'magic-link';
  return MAIL_LINK_TARGETS[to].action.replace(/^\/api\/auth/, '');
}

/** Better Auth's own endpoints, under /api/auth. */
export async function authCall(
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...opts.headers, origin: ORIGIN };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const req = new Request(new URL(`/api/auth${path}`, ORIGIN), {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return (method === 'GET' ? authRoute.GET : authRoute.POST)(req);
}

/** `name=value; …` from a response's Set-Cookie headers. */
export function cookieFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}
