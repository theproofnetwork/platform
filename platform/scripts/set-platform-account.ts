/**
 * Make an existing account the platform's own (#78): handle `qedmarket`, shown with the official tick.
 *
 *   npm run account:platform -- --handle <its handle now>
 *
 * One account only: whichever had it before loses it (`setPlatformAccount`). The seed does this for its admin.
 *
 * Use a fresh account (#78's review): the tick shows on everything an account ever wrote, and its name is
 * replaced. One that has commented, traded, submitted or opened a market is refused unless `--used` is given.
 */
import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { accounts, comments, markets, orders, submissions } from '@/db/schema';
import { setPlatformAccount } from '@/server/accounts';

async function main() {
  const i = process.argv.indexOf('--handle');
  const handle = i >= 0 ? process.argv[i + 1] : undefined;
  if (!handle) throw new Error('usage: npm run account:platform -- --handle <handle>');
  const db = getDb();
  const [account] = await db.select().from(accounts).where(eq(accounts.handle, handle));
  if (!account) throw new Error(`no account has the handle ${handle}`);
  const used = await Promise.all(
    [
      db.select({ id: comments.id }).from(comments).where(eq(comments.accountId, account.id)).limit(1),
      db.select({ id: orders.id }).from(orders).where(eq(orders.accountId, account.id)).limit(1),
      db.select({ id: submissions.id }).from(submissions).where(eq(submissions.accountId, account.id)).limit(1),
      db.select({ id: markets.id }).from(markets).where(eq(markets.createdBy, account.id)).limit(1),
    ].map(async (q) => (await q).length > 0),
  );
  if (used.some(Boolean) && !process.argv.includes('--used'))
    throw new Error(
      `@${handle} has commented, traded, submitted or opened a market: the tick would show on all of it. Use a fresh account, or pass --used.`,
    );
  const updated = await setPlatformAccount(account, db);
  console.log(`@${handle} is now @${updated.handle}, the platform account`);
  await getPool().end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
