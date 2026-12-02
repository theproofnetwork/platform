/**
 * `www.` hosts answer with a permanent redirect to the apex, path and query kept,
 * before the site gate: qedmarket.com is the one address (the web Worker has
 * both as custom domains).
 */
export function wwwRedirect(req: Request): Response | null {
  const url = new URL(req.url);
  if (!url.hostname.startsWith('www.')) return null;
  url.hostname = url.hostname.slice(4);
  return Response.redirect(url.toString(), 301);
}
