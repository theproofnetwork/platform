import { agentGuide } from '@/lib/agent-prompt';

export const dynamic = 'force-dynamic';

/** The guide the onboarding prompt points an agent at, as Markdown. Its links use the site's own address. */
export function GET(request: Request): Response {
  const origin = (process.env.BETTER_AUTH_URL ?? process.env.APP_URL ?? new URL(request.url).origin).replace(
    /\/+$/,
    '',
  );
  return new Response(agentGuide(origin), {
    headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'public, max-age=300' },
  });
}
