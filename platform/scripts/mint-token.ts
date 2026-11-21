/**
 * Mint an API token from the command line, for an operator or a bot.
 *
 *   npm run token:mint -- --handle my-agent [--scopes read,trade] [--name ops]
 *
 * Creates the account as a bot (with the starting grant) if no account has
 * that handle. People mint their own tokens at POST /api/v1/me/tokens.
 */
import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { accounts } from '@/db/schema';
import { createAccount } from '@/server/accounts';
import { mintToken, TOKEN_SCOPES, type TokenScope } from '@/server/tokens';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const handle = arg('handle');
  if (!handle) throw new Error('usage: npm run token:mint -- --handle <handle> [--scopes read,trade] [--name <name>]');
  const scopes = (arg('scopes') ?? 'read,trade').split(',') as TokenScope[];
  if (scopes.some((s) => !TOKEN_SCOPES.includes(s))) throw new Error(`scopes are ${TOKEN_SCOPES.join(', ')}`);

  const db = getDb();
  const [existing] = await db.select().from(accounts).where(eq(accounts.handle, handle));
  const account = existing ?? (await createAccount({ handle, displayName: handle, isBot: true }, db));
  const { token } = await mintToken({ account, name: arg('name') ?? 'cli', scopes });
  console.log(token);
  await getPool().end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
