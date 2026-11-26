/** This site's public origin, without a trailing slash, for links in mails and in agent sign-in answers. */
export function siteUrl(): string {
  const url = process.env.BETTER_AUTH_URL ?? process.env.APP_URL;
  if (!url) throw new Error('BETTER_AUTH_URL is not set');
  return url.replace(/\/+$/, '');
}
