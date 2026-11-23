/**
 * Register a verifier from the command line, for an operator: the same as an
 * admin's POST /api/v1/verifiers, for hosts where the API is behind the
 * site-wide password (which blocks Bearer tokens).
 *
 *   npm run verifier:register -- --by <admin handle> scripts/verifiers/lean.json
 *
 * The file is a CreateVerifierRequest. In production, on the host:
 *   docker compose -f docker-compose.prod.yml --env-file .env.production --profile tools \
 *     run --rm tools npm run verifier:register -- --by <handle> scripts/verifiers/lean.json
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
  await getPool().end();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
