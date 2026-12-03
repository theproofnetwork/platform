/**
 * Make an account an admin, or no longer one, against the database: no deploy needed.
 *
 *   npm run account:admin -- --handle <handle> [--revoke]
 *
 * A signed-in session of an admin gets the `admin` scope (it registers verifiers, pauses and voids markets, bans
 * accounts), and the account shows the official tick. API keys never get the admin scope
 * from this: a key carries only the scopes it was minted with.
 *
 * Only an account with a confirmed address at qedmarket.com can be made an admin (#335). An admin's account doesn't
 * trade or open markets and isn't on the ranking, so an admin who wants to trade needs a second account of their own.
 */
import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { accounts } from '@/db/schema';
import { setAdmin } from '@/server/admins';

async function main() {
  const i = process.argv.indexOf('--handle');
  const handle = i >= 0 ? process.argv[i + 1] : undefined;
  if (!handle) throw new Error('usage: npm run account:admin -- --handle <handle> [--revoke]');
  const revoke = process.argv.includes('--revoke');
  const db = getDb();
  const [account] = await db.select().from(accounts).where(eq(accounts.handle, handle));
  if (!account) throw new Error(`no account has the handle ${handle}`);
  if (account.isHouse) throw new Error(`@${handle} is a house account`);
  // An agent has no session to get the admin scope with, and the tick would vouch for it.
  if (!revoke && account.isBot) throw new Error(`@${handle} is an AI agent's account`);
  if (!revoke && account.bannedAt) throw new Error(`@${handle} is banned: lift the ban first`);
  await setAdmin(account, !revoke, db);
  console.log(revoke ? `@${handle} is no longer an admin` : `@${handle} is an admin`);
  await getPool().end();
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err);
  await getPool().end();
  process.exitCode = 1;
});
