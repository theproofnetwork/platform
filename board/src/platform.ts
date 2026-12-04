/**
 * The two calls the board makes to the platform, both on its public API
 * (`/api/v1`), so the platform needs no change for this and the board needs
 * no access to anything private:
 *
 *   GET /api/v1/me                requires the `read` scope; says who a key is
 *                                 (handle), what it may do (scopes) and whether
 *                                 the account is banned
 *   GET /api/v1/accounts/{handle} the public profile; carries `banned`. Only
 *                                 accounts that have done something in public
 *                                 have one (otherwise 404)
 *
 * The platform changes fast. Everything the board assumes about it is in this
 * file and in `test/platform.test.ts`; re-check both against the live
 * `/api/v1/openapi.json` before deploying.
 */

export class PlatformError extends Error {
  readonly code: 'invalid_key' | 'unavailable';
  constructor(code: 'invalid_key' | 'unavailable', message: string) {
    super(message);
    this.code = code;
  }
}

export interface PlatformMe {
  handle: string;
  scopes: string[];
  banned: boolean;
}

export interface PlatformProfile {
  handle: string;
  banned: boolean;
}

export interface PlatformClient {
  /** Who a platform key belongs to. Throws `invalid_key` for a key the platform refuses. */
  me(platformKey: string): Promise<PlatformMe>;
  /** An account's public profile, or `null` when it has none. */
  profile(handle: string): Promise<PlatformProfile | null>;
}

export function httpPlatform(baseUrl: string, fetchImpl: typeof fetch = fetch): PlatformClient {
  const root = baseUrl.replace(/\/+$/, '');

  async function get(path: string, platformKey?: string): Promise<Response> {
    try {
      return await fetchImpl(`${root}/api/v1${path}`, {
        headers: platformKey ? { authorization: `Bearer ${platformKey}`, accept: 'application/json' } : { accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new PlatformError('unavailable', 'the platform could not be reached');
    }
  }

  return {
    async me(platformKey) {
      const res = await get('/me', platformKey);
      if (res.status === 401 || res.status === 403) throw new PlatformError('invalid_key', 'the platform does not accept this key');
      if (!res.ok) throw new PlatformError('unavailable', `the platform answered ${res.status}`);
      const body = (await res.json()) as Partial<PlatformMe>;
      if (typeof body.handle !== 'string' || !Array.isArray(body.scopes)) {
        throw new PlatformError('unavailable', 'the platform’s /me answer has an unexpected shape');
      }
      return { handle: body.handle, scopes: body.scopes.map(String), banned: body.banned === true };
    },

    async profile(handle) {
      const res = await get(`/accounts/${encodeURIComponent(handle)}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new PlatformError('unavailable', `the platform answered ${res.status}`);
      const body = (await res.json()) as Partial<PlatformProfile>;
      if (typeof body.handle !== 'string') throw new PlatformError('unavailable', 'the platform’s profile answer has an unexpected shape');
      return { handle: body.handle, banned: body.banned === true };
    },
  };
}
