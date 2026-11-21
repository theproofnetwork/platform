'use client';

import { createAuthClient } from 'better-auth/react';
import { emailOTPClient, magicLinkClient } from 'better-auth/client/plugins';

/** Better Auth's browser client, for signing in and out. Everything else goes through `/api/v1`. */
export const authClient = createAuthClient({ plugins: [emailOTPClient(), magicLinkClient()] });
