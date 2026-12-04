import 'dotenv/config';
import { lookup } from 'node:dns/promises';
import { getPool } from '@/db';
import { defaultFetchDeps, refreshInstitutionLogos } from '@/server/institution-logos';

/**
 * Looks up the icons of up to 20 institutions that need one: from their own websites into `institution_logos`
 * (`server/institution-logos.refreshInstitutionLogos`). The Worker does it daily (`src/worker.ts`); this is for a host
 * without the Worker's cron, and for running it by hand. Running it more often is harmless: a name with no icon is
 * left alone for 30 days, a found icon for 90.
 *
 * Here host names are looked up first, and one that resolves to a private, loopback, link-local or metadata address is
 * refused (`lib/ssrf.ts`). Run it from a host whose network you trust: the lookup and the connection are two steps.
 * `LOGO_FETCH_USER_AGENT` (optional) is the `User-Agent` it sends; the default is a plain product token.
 *
 *   npm run institutions:logos
 */
async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  try {
    const deps = defaultFetchDeps({
      resolve: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
    });
    const report = await refreshInstitutionLogos({ deps });
    console.log(
      `institutions:logos: ${report.looked} looked at, ${report.found.length} with an icon, ${report.notFound} without, ${report.failed} not reachable`,
    );
  } finally {
    await getPool().end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
