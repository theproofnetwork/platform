import { z } from 'zod';
import { EngineError } from '../errors';
import { rateLimitHeaders } from '../ratelimit';
import type { Principal } from '../auth';
import { ApiError, fromEngineError, type ApiErrorCode } from './errors';

/**
 * The HTTP edge of `/api/v1`: one error shape, `Cache-Control: no-store` on
 * everything, and Zod on the way in and on the way out.
 */

/**
 * The header carrying the real client IP. Exported for configuration that must
 * name it (Better Auth's rate limiter); code that needs the IP calls
 * `clientIp()`.
 */
// The one sanctioned spelling; see the lint rule in eslint.config.mjs.
// eslint-disable-next-line no-restricted-syntax
export const CLIENT_IP_HEADER = 'cf-connecting-ip';

/**
 * The client's IP address. **The only place that reads it.**
 *
 * Every request reaches the origin from a Cloudflare proxy, so the socket
 * address is Cloudflare's and `X-Forwarded-For` is whatever the client chose
 * to send. The real client is `Cf-Connecting-Ip`, and that header is only
 * trustworthy because the origin refuses non-Cloudflare sources (`cfonly` on the shared Traefik). Never key anything on `X-Forwarded-For` or
 * on the socket.
 *
 * `null` when the header is absent (local dev, tests).
 */
export function clientIp(req: Request): string | null {
  const ip = req.headers.get(CLIENT_IP_HEADER)?.trim();
  return ip ? ip : null;
}

const BASE_HEADERS: Record<string, string> = {
  // A cached quote or portfolio served to the wrong trader is a correctness
  // bug. Cloudflare should also bypass cache for /api/*; this is the braces.
  'Cache-Control': 'no-store',
};

export function errorResponse(
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response {
  const body: { error: { code: ApiErrorCode; message: string; details?: Record<string, unknown> } } = {
    error: { code, message },
  };
  if (details !== undefined) body.error.details = details;
  return Response.json(body, { status, headers: { ...BASE_HEADERS, ...headers } });
}

function zodDetails(err: z.ZodError): Record<string, unknown> {
  return {
    issues: err.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
  };
}

/**
 * Validate a response body against its schema and send it. A response that
 * does not match the contract is a bug on our side, and it becomes a 500
 * rather than a surprise in a client.
 */
/**
 * The wire form of a body: every `bigint` (money, shares) as a decimal string
 * and every `Date` as ISO 8601, so the response schema sees what the client will.
 */
export function toWire(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toWire);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toWire(v)]));
  }
  return value;
}

export function respond<S extends z.ZodType>(
  schema: S,
  body: unknown,
  init: { status?: number; principal?: Principal | null; headers?: Record<string, string> } = {},
): Response {
  const parsed = schema.safeParse(toWire(body));
  if (!parsed.success) {
    console.error('response failed its schema', zodDetails(parsed.error));
    throw new ApiError(500, 'internal_error', 'response failed validation');
  }
  const rl = init.principal?.rateLimit;
  return Response.json(parsed.data, {
    status: init.status ?? 200,
    headers: { ...BASE_HEADERS, ...(rl ? rateLimitHeaders(rl) : {}), ...init.headers },
  });
}

/**
 * Refuses a NUL character anywhere in a request's input: Postgres can't hold
 * one in text, so it would fail the first query that used it, as a 500.
 */
function refuseNul(value: unknown, where: string): void {
  const stack = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') {
      if (v.includes('\0')) throw new ApiError(400, 'validation_error', `${where} contains the character U+0000`);
    } else if (Array.isArray(v)) {
      stack.push(...v);
    } else if (v !== null && typeof v === 'object') {
      for (const [key, inner] of Object.entries(v)) stack.push(key, inner);
    }
  }
}

export async function parseBody<S extends z.ZodType>(req: Request, schema: S): Promise<z.output<S>> {
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    throw new ApiError(400, 'validation_error', 'request body must be JSON');
  }
  refuseNul(json, 'the request body');
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new ApiError(400, 'validation_error', 'invalid request body', zodDetails(parsed.error));
  }
  return parsed.data;
}

export function parseQuery<S extends z.ZodType>(req: Request, schema: S): z.output<S> {
  const params = Object.fromEntries(new URL(req.url).searchParams);
  refuseNul(params, 'the query');
  const parsed = schema.safeParse(params);
  if (!parsed.success) {
    throw new ApiError(400, 'validation_error', 'invalid query', zodDetails(parsed.error));
  }
  return parsed.data;
}

export function parseParam<S extends z.ZodType>(value: unknown, schema: S, name: string): z.output<S> {
  refuseNul(value, `path parameter "${name}"`);
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ApiError(400, 'validation_error', `invalid path parameter "${name}"`, zodDetails(parsed.error));
  }
  return parsed.data;
}

type Params = Record<string, string | string[]>;
type RouteContext = { params: Promise<Params> };

/**
 * Wrap a route handler: every thrown error becomes the one error shape.
 * Handlers throw `ApiError` or let an `EngineError` through; anything else is
 * a 500 whose details stay in the server log.
 */
export function route(
  fn: (req: Request, params: Params) => Promise<Response>,
): (req: Request, ctx: RouteContext) => Promise<Response> {
  return async (req, ctx) => {
    try {
      const params = ctx?.params ? await ctx.params : {};
      return await fn(req, params);
    } catch (err) {
      if (err instanceof ApiError) {
        return errorResponse(err.status, err.code, err.message, err.details, err.headers);
      }
      if (err instanceof EngineError) {
        const api = fromEngineError(err);
        return errorResponse(api.status, api.code, api.message, api.details);
      }
      console.error(err);
      return errorResponse(500, 'internal_error', 'internal error');
    }
  };
}

export function toIso(d: Date): string {
  return d.toISOString();
}

export function toIsoOrNull(d: Date | null): string | null {
  return d ? d.toISOString() : null;
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
type Method = (typeof METHODS)[number];

/**
 * Handlers for the methods a route does *not* support, so that a wrong method
 * still gets the one error shape (and an `Allow` header) rather than Next's
 * empty 405. Spread into a route file:
 * `export const { PUT, PATCH, DELETE } = methodNotAllowed('GET', 'POST');`
 */
export function methodNotAllowed(...allowed: Method[]): Record<Method, (req: Request) => Response> {
  const handler = (req: Request) =>
    errorResponse(405, 'method_not_allowed', `${req.method} is not allowed here`, undefined, {
      Allow: allowed.join(', '),
    });
  return Object.fromEntries(METHODS.map((m) => [m, handler])) as Record<Method, (req: Request) => Response>;
}
