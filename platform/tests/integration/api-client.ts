import { randomUUID } from 'node:crypto';
import { getDb } from '@/db';
import { user } from '@/db/auth-schema';
import { ensureAccountForUser } from '@/server/accounts';
import { mintToken, type TokenScope } from '@/server/tokens';

/**
 * Calls the real route modules under `src/app/api/v1` with real `Request`s and
 * returns real `Response`s, without starting a server. The route is found by
 * matching the URL path against the file system's `[param]` segments.
 */

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;

const ROUTES = [
  'version',
  'openapi.json',
  'problems',
  'problems/[id]',
  'markets',
  'markets/[id]',
  'markets/[id]/liquidity',
  'markets/[id]/quote',
  'markets/[id]/orders',
  'markets/[id]/submissions',
  'markets/[id]/comments',
  'comments/[id]/replies',
  'submissions/[id]',
  'me',
  'me/mentions',
  'me/positions',
  'me/orders',
  'me/submissions',
  'me/tokens',
  'me/tokens/[id]',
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
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<ApiResult> {
  const url = new URL(`http://test.local/api/v1${path}`);
  const found = match(url.pathname.replace(/^\/api\/v1/, ''));
  if (!found) throw new Error(`no route for ${path}`);
  const mod = (await import(/* @vite-ignore */ `@/app/api/v1/${found.route}/route`)) as Record<string, Handler>;
  const handler = mod[method];
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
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
