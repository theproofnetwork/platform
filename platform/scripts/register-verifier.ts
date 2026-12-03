/**
 * Register a verifier from the command line, for an operator: the same as an
 * admin's POST /api/v1/verifiers, for hosts where the API is behind the
 * site-wide password (which blocks Bearer tokens).
 *
 *   npm run verifier:register -- --by <admin handle> verifier.json
 *
 * The file is a CreateVerifierRequest, with the manifest and, if it has any,
 * `versions`: what the verifier checks with at that commit, e.g.
 * `{ "lean": "v4.34.0-rc2" }` (issue #79). For the Lean verifier, the Lean
 * verifier workflow (theproofnetwork/lean-verifier) prints them from
 * `toolchain/toolchain.lock` at the commit it built. They can't be changed after, so take them from that commit.
 * A new release of the same verifier may set `reusesArchivesOf` to the previous release's id (issue #41): its
 * jobs then start from that one's archives, read-only, instead of compiling Mathlib again.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { accounts } from '@/db/schema';
import { CreateVerifierRequest } from '@/server/api/schemas';
import { createVerifier } from '@/server/challenges';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const by = arg('by');
  const file = process.argv.at(-1);
  if (!by || !file?.endsWith('.json')) {
    throw new Error('usage: npm run verifier:register -- --by <admin handle> <verifier.json>');
  }
  const body = CreateVerifierRequest.parse(JSON.parse(readFileSync(file, 'utf8')));
  const db = getDb();
  const [admin] = await db.select().from(accounts).where(eq(accounts.handle, by));
  if (!admin) throw new Error(`no account with the handle ${by}`);
  const verifier = await createVerifier({ ...body, createdBy: admin.id }, db);
  console.log(`registered verifier ${verifier.slug} (${verifier.id}): ${verifier.image}`);
  console.log(`versions: ${JSON.stringify(verifier.versions)}`);
  await getPool().end();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
