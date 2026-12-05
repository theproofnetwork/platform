/**
 * Give a dedicated sign-in access to the permanent @qedmarket account.
 *
 *   npm run account:platform -- --handle <login's current account> [--replace]
 *
 * A replacement revokes both sign-ins' sessions and keys. The new operator signs in again.
 */
import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { accounts, comments, markets, orders, submissions } from '@/db/schema';
import { setPlatformAccount } from '@/server/accounts';

async function main() {
  const i = process.argv.indexOf('--handle');
  const handle = i >= 0 ? process.argv[i + 1] : undefined;
  if (!handle) throw new Error('usage: npm run account:platform -- --handle <handle> [--replace]');
  const db = getDb();
  const [account] = await db.select().from(accounts).where(eq(accounts.handle, handle));
  if (!account) throw new Error(`no account has the handle ${handle}`);
  if (account.isPlatform) {
    console.log(`@${handle} is already the platform account`);
    await getPool().end();
    return;
  }
  const used = await Promise.all(
    [
      db.select({ id: comments.id }).from(comments).where(eq(comments.accountId, account.id)).limit(1),
      db.select({ id: orders.id }).from(orders).where(eq(orders.accountId, account.id)).limit(1),
      db.select({ id: submissions.id }).from(submissions).where(eq(submissions.accountId, account.id)).limit(1),
      db.select({ id: markets.id }).from(markets).where(eq(markets.createdBy, account.id)).limit(1),
    ].map(async (q) => (await q).length > 0),
  );
  if (used.some(Boolean))
    throw new Error(
      `@${handle} has commented, traded, submitted or opened a market: its activity and balance would stay on the old account. Use a dedicated fresh sign-in.`,
    );
  const updated = await setPlatformAccount(account, db, { replace: process.argv.includes('--replace') });
  console.log(`The sign-in for @${handle} now operates @${updated.handle}. Sign in again to use it.`);
  await getPool().end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
