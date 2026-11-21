import { randomBytes } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { apiKey } from '@better-auth/api-key';
import { getDb, type Database } from '@/db';
import * as authSchema from '@/db/auth-schema';
import { CLIENT_IP_HEADER } from './api/http';
import { ensureAccountForUser } from './accounts';

/**
 * Better Auth, mounted in-app at `/api/auth` with its tables in our Postgres,
 * as in acceptodds. It owns identity: users, sessions and API keys. It does
 * **not** own traders: `accounts` is ours, one row per Better Auth `user`.
 *
 * People sign in with GitHub (`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`), or,
 * with `ENABLE_DEV_LOGIN=1`, as the shared dev admin with a password
 * (`dev-account.ts`).
 * Agents use API keys, which a signed-in person mints at `POST /api/v1/me/tokens`.
 *
 * Nothing outside `server/auth.ts` should ask this module who a request is.
 */

export const API_KEY_PREFIX = 'px_live_';

/** Scopes are stored as the plugin's permissions on one resource, `{ api: ['read', 'trade'] }`. */
export const API_KEY_RESOURCE = 'api';

function baseURL(): string {
  const url = process.env.BETTER_AUTH_URL ?? process.env.APP_URL;
  if (!url) throw new Error('BETTER_AUTH_URL is not set');
  return url;
}

/**
 * The API-key plugin's own routes, all off. Keys are minted, listed and
 * revoked only through `/api/v1/me/tokens` (`server/tokens.ts`). Left on,
 * `/api-key/update` would let a session switch a revoked key back on.
 */
const DISABLED_API_KEY_PATHS = [
  '/api-key/create',
  '/api-key/get',
  '/api-key/list',
  '/api-key/update',
  '/api-key/delete',
];

function github() {
  const clientId = process.env.GITHUB_CLIENT_ID;
  const clientSecret = process.env.GITHUB_CLIENT_SECRET;
  return clientId && clientSecret ? { github: { clientId, clientSecret } } : {};
}

export function createAuth(database: Database) {
  return betterAuth({
    appName: 'proofexchange',
    baseURL: baseURL(),
    secret: process.env.BETTER_AUTH_SECRET,
    trustedOrigins: [new URL(baseURL()).origin],
    database: drizzleAdapter(database, { provider: 'pg', schema: authSchema }),
    socialProviders: github(),
    // Password sign-in only for the shared dev account (`dev-account.ts`), never sign-up.
    emailAndPassword: { enabled: process.env.ENABLE_DEV_LOGIN === '1', disableSignUp: true },
    user: { changeEmail: { enabled: false } },
    databaseHooks: {
      user: {
        create: {
          // The trader account, and its starting grant, comes with the user.
          // `server/auth.ts` repeats this lazily, so a failure here costs a retry.
          after: async (user) => {
            await ensureAccountForUser({ id: user.id, name: user.name, email: user.email }, database);
          },
        },
      },
      session: {
        create: {
          // Better Auth stores each session's IP and user agent for a device list we
          // don't have. Store neither: a network address per sign-in is personal data.
          before: async () => ({ data: { ipAddress: null, userAgent: null } }),
        },
      },
    },
    disabledPaths: ['/update-user', ...DISABLED_API_KEY_PATHS],
    advanced: {
      // Better Auth skips its origin check when NODE_ENV=test; keep it on.
      disableOriginCheck: false,
      // The real client is Cf-Connecting-Ip; see `clientIp()`.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    plugins: [
      apiKey({
        defaultPrefix: API_KEY_PREFIX,
        // `px_live_` + 32 random bytes. The plugin stores only its SHA-256.
        customKeyGenerator: ({ prefix }) => `${prefix ?? API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`,
        startingCharactersConfig: { shouldStore: true, charactersLength: 16 },
        requireName: true,
        // One rate limiter, not two: `server/ratelimit.ts` limits every authenticated request.
        rateLimit: { enabled: false },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

let cached: Auth | undefined;

/** Lazy, like `getDb()`: `next build` imports every route module and must not need a database or a secret. */
export function getAuth(): Auth {
  cached ??= createAuth(getDb());
  return cached;
}
