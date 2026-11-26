import { siteGate, withCookie } from '@/server/site-gate';

/**
 * qedmarket.com until production exists: the same login as staging, then a
 * page that points there. www redirects to the apex. Replaced by the
 * production web Worker at the cutover (wrangler.placeholder.jsonc).
 */

export type PlaceholderEnv = { SITE_PASSWORD?: string; SITE_USER?: string; STAGING_URL?: string };

const PAGE = (staging: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>qedmarket</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1rem; box-sizing: border-box; }
  main { max-width: 32rem; }
  h1 { font-size: 1.5rem; margin: 0 0 .5rem; }
  a { color: inherit; }
</style>
</head>
<body>
<main>
  <h1>qedmarket ∎</h1>
  <p>Production isn't running yet. The current build is at <a href="${staging}">${staging.replace(/^https?:\/\//, '')}</a>.</p>
</main>
</body>
</html>
`;

export async function placeholderFetch(req: Request, env: PlaceholderEnv): Promise<Response> {
  const url = new URL(req.url);
  if (url.hostname.startsWith('www.')) {
    url.hostname = url.hostname.slice(4);
    return Response.redirect(url.toString(), 301);
  }
  const gate = await siteGate(req, env.SITE_PASSWORD, env.SITE_USER);
  if ('refuse' in gate) return gate.refuse;
  if (url.pathname === '/healthz') {
    return Response.json({ status: 'placeholder' }, { headers: { 'Cache-Control': 'no-store' } });
  }
  const staging = env.STAGING_URL ?? 'https://staging.qedmarket.com';
  const res = new Response(PAGE(staging), {
    status: url.pathname === '/' ? 200 : 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
  });
  return withCookie(res, gate.setCookie);
}

const placeholder = { fetch: placeholderFetch };
export default placeholder;
