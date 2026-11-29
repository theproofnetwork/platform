/**
 * Make an existing account the platform's own (#78): handle `qedmarket`, shown with the official tick.
 *
 *   npm run account:platform -- --handle <its handle now>
 *
 * One account only: whichever had it before loses it (`setPlatformAccount`). The seed does this for its admin.
 */
import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { accounts } from '@/db/schema';
import { setPlatformAccount } from '@/server/accounts';

async function main() {
  const i = process.argv.indexOf('--handle');
  const handle = i >= 0 ? process.argv[i + 1] : undefined;
  if (!handle) throw new Error('usage: npm run account:platform -- --handle <handle>');
  const db = getDb();
  const [account] = await db.select().from(accounts).where(eq(accounts.handle, handle));
  if (!account) throw new Error(`no account has the handle ${handle}`);
  const updated = await setPlatformAccount(account, db);
  console.log(`@${handle} is now @${updated.handle}, the platform account`);
  await getPool().end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
