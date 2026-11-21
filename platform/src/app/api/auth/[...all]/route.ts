import { toNextJsHandler } from 'better-auth/next-js';
import { getAuth } from '@/server/better-auth';

export const dynamic = 'force-dynamic';

// Resolved per request, so `next build` needs no database or secret.
export const GET = (req: Request) => toNextJsHandler(getAuth()).GET(req);
export const POST = (req: Request) => toNextJsHandler(getAuth()).POST(req);
