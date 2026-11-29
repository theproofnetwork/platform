import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { getDb } from '@/db';
import { user } from '@/db/auth-schema';
import { accounts, marketMailDeliveries, marketMails, markets, outcomes, problems } from '@/db/schema';
import { problemPath } from '@/lib/paths';
import { marketLabel } from '@/lib/market-kinds';
import { renderResolutionMail } from '@/lib/market-mail';
import { shortId } from '@/lib/problem-numbers';
import type { Db, Executor } from './ledger';
import { sendMail } from './mail';
import { consume, type RateLimitConfig } from './ratelimit';
import { siteUrl } from './site';
import { unsubscribeToken } from './unsubscribe';

/**
 * Mail to the people a problem concerns when some of its markets resolve
 * (issue #94): those who held shares in a market that resolved and those who
 * follow the problem. A submission is not mailed before its verdict: a pass
 * resolves the markets, and that is the news.
 *
 * 1. **Queued** in `market_mails` by the transaction that resolved the market
 *    (`engine.resolve`), so a rollback sends nothing. One row per market, so a
 *    market mails an account at most once.
 * 2. **Grouped** by {@link sendMarketMails}: the waiting rows of one problem
 *    become one mail, with a `market_mail_deliveries` row per recipient,
 *    unique per (mail, account) and written before anything is sent, so two
 *    senders can't mail anyone twice. Recipients are filtered as in
 *    `mentions.ts`: opted in, not banned, not a bot or the house, a confirmed
 *    address. Done in SQL, however many holders there are.
 * 3. **Sent** {@link MARKET_MAIL_BATCH} at a time: each run claims the next
 *    pending deliveries, so the cron goes on where the last run stopped. A
 *    failure is per recipient: its delivery is tried again on a later run, up
 *    to {@link MARKET_MAIL_TRIES} times, and the others go on.
 *
 * Each recipient has a budget per kind of mail, `market-mail:<kind>:<account>`
 * ({@link MARKET_MAIL_BUDGET}); over it the delivery is skipped.
 */
export const MARKET_MAIL_BUDGET: RateLimitConfig = { burst: 20, perSecond: 20 / 86_400 };
export const MARKET_MAIL_BATCH = 50;
export const MARKET_MAIL_TRIES = 3;
/** A claim this old is taken to have crashed, and its delivery is tried again. */
const CLAIM_MS = 10 * 60_000;
/** Finished mails are kept this long, as a record, then deleted. */
const KEEP_MS = 7 * 86_400_000;

/** `holders`: who held shares of the market just before it resolved (resolving zeroes them). */
export async function queueResolutionMail(
  tx: Executor,
  problemId: string,
  marketId: string,
  holders: readonly string[],
): Promise<void> {
  await tx
    .insert(marketMails)
    .values({ problemId, marketId, holders: [...new Set(holders)] })
    .onConflictDoNothing();
}

/** Who may get a market mail now, as in `mentions.ts`. */
const mailable = and(
  eq(accounts.marketMailOptIn, true),
  isNull(accounts.bannedAt),
  eq(accounts.isBot, false),
  eq(accounts.isHouse, false),
  eq(user.emailVerified, true),
);

/**
 * Groups what was queued, then sends the next {@link MARKET_MAIL_BATCH} mails. Called by the cron
 * at the end of every tick and after verdicts are acted on (`worker.ts`). Returns how many it sent.
 */
export async function sendMarketMails(database: Db = getDb(), now: Date = new Date()): Promise<number> {
  await groupQueued(database);
  const sent = await sendBatch(database, now);
  await database.execute(sql`
    delete from ${marketMails} m
    where m.mail_id is not null and m.created_at < ${new Date(now.getTime() - KEEP_MS)}
      and not exists (select 1 from ${marketMailDeliveries} d where d.mail_id = m.mail_id and d.status = 'pending')`);
  return sent;
}

/** The waiting rows of each problem become one mail, and its deliveries. One transaction: all or nothing. */
async function groupQueued(database: Db): Promise<void> {
  await database.transaction(async (tx) => {
    const grouped = await tx.execute<{ mail_id: string }>(sql`
      with waiting as (
        select id, problem_id from ${marketMails} where mail_id is null order by id limit 1000 for update skip locked
      ), firsts as (
        select problem_id, min(id) as mail_id from waiting group by problem_id
      )
      update ${marketMails} m set mail_id = f.mail_id
      from waiting w join firsts f using (problem_id)
      where m.id = w.id
      returning m.mail_id`);
    const mailIds = [...new Set(grouped.rows.map((r) => String(r.mail_id)))];
    if (mailIds.length === 0) return;
    const ids = sql`${`{${mailIds.join(',')}}`}::bigint[]`;
    await tx.execute(sql`
      insert into ${marketMailDeliveries} (mail_id, account_id, kind)
      select distinct c.mail_id, c.account_id, 'resolution'
      from (
        select m.mail_id, unnest(m.holders) as account_id from ${marketMails} m where m.mail_id = any(${ids})
        union
        select m.mail_id, f.account_id from ${marketMails} m
          join follows f on f.problem_id = m.problem_id
          where m.mail_id = any(${ids})
      ) c
      join ${accounts} on ${accounts.id} = c.account_id
      join ${user} on ${user.id} = ${accounts.userId}
      where ${mailable}
      on conflict do nothing`);
  });
}

type Delivery = typeof marketMailDeliveries.$inferSelect;

/** Claims the next pending deliveries, counting a try, and sends each on its own. */
async function sendBatch(database: Db, now: Date): Promise<number> {
  const stale = new Date(now.getTime() - CLAIM_MS);
  const claimed = await database.execute<{ mail_id: string; account_id: string; kind: 'resolution'; tries: number }>(
    sql`
    update ${marketMailDeliveries} d set claimed_at = ${now}, tries = d.tries + 1
    from (
      select mail_id, account_id from ${marketMailDeliveries}
      where status = 'pending' and (claimed_at is null or claimed_at < ${stale})
      order by mail_id, account_id
      limit ${MARKET_MAIL_BATCH}
      for update skip locked
    ) next
    where d.mail_id = next.mail_id and d.account_id = next.account_id
    returning d.mail_id, d.account_id, d.kind, d.tries`,
  );
  if (claimed.rows.length === 0) return 0;

  // Asked again: an account may have opted out or been banned since it was grouped.
  const still = await database
    .select({ accountId: accounts.id, email: user.email })
    .from(accounts)
    .innerJoin(user, eq(user.id, accounts.userId))
    .where(
      and(
        inArray(
          accounts.id,
          claimed.rows.map((d) => d.account_id),
        ),
        mailable,
      ),
    );
  const emails = new Map(still.map((r) => [r.accountId, r.email]));
  const mails = new Map<string, Awaited<ReturnType<typeof mailOf>>>();

  let sent = 0;
  for (const d of claimed.rows) {
    const key = { mailId: BigInt(d.mail_id), accountId: d.account_id };
    try {
      const email = emails.get(d.account_id);
      if (!mails.has(d.mail_id)) mails.set(d.mail_id, await mailOf(key.mailId, database));
      const mail = mails.get(d.mail_id);
      if (!email || !mail) {
        await finish(database, key, 'skipped');
        continue;
      }
      const budget = await consume(`market-mail:${d.kind}:${d.account_id}`, MARKET_MAIL_BUDGET, poolOf(database));
      if (!budget.allowed) {
        await finish(database, key, 'skipped');
        continue;
      }
      await sendMail({ to: email, ...(await mail(d.account_id)) });
      await finish(database, key, 'sent', now);
      sent += 1;
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'market mail failed',
          mailId: d.mail_id,
          tries: d.tries,
          error: String(err),
        }),
      );
      // Tried again on a later run, until it has failed MARKET_MAIL_TRIES times.
      await (
        d.tries >= MARKET_MAIL_TRIES
          ? finish(database, key, 'failed')
          : database
              .update(marketMailDeliveries)
              .set({ claimedAt: null })
              .where(
                and(eq(marketMailDeliveries.mailId, key.mailId), eq(marketMailDeliveries.accountId, key.accountId)),
              )
      ).catch(() => {});
    }
  }
  return sent;
}

async function finish(
  database: Db,
  key: { mailId: bigint; accountId: string },
  status: Exclude<Delivery['status'], 'pending'>,
  sentAt?: Date,
): Promise<void> {
  await database
    .update(marketMailDeliveries)
    .set({ status, claimedAt: null, sentAt: sentAt ?? null })
    .where(and(eq(marketMailDeliveries.mailId, key.mailId), eq(marketMailDeliveries.accountId, key.accountId)));
}

/**
 * The pool `database` runs on, for the budget's bucket: the cron has no request to scope a pool
 * to, and outside one `getPool` would make a new one each time.
 */
function poolOf(database: Db): Pool | undefined {
  const client = (database as { $client?: unknown }).$client;
  return client instanceof Pool ? client : undefined;
}

/** One mail's text for each of its recipients (only the unsubscribe link differs), or null if nothing is left of it. */
async function mailOf(mailId: bigint, database: Db) {
  const rows = await database
    .select({
      problemNumber: problems.number,
      problemSlug: problems.slug,
      title: problems.title,
      kind: markets.kind,
      dueAt: markets.dueAt,
      outcome: outcomes.label,
    })
    .from(marketMails)
    .innerJoin(problems, eq(problems.id, marketMails.problemId))
    .innerJoin(markets, eq(markets.id, marketMails.marketId))
    .innerJoin(outcomes, eq(outcomes.id, markets.resolvedOutcomeId))
    .where(eq(marketMails.mailId, mailId))
    .orderBy(asc(markets.dueAt));
  if (rows.length === 0) return null;
  const [first] = rows;
  const list = rows.map((m) => ({
    label: marketLabel(m.kind, m),
    outcome: m.outcome === 'yes' ? ('yes' as const) : ('no' as const),
  }));
  const base = siteUrl();
  const url = `${base}${problemPath({ number: first.problemNumber, slug: first.problemSlug })}`;
  return async (accountId: string) => {
    const token = encodeURIComponent(await unsubscribeToken(accountId));
    const mail = renderResolutionMail({
      title: first.title,
      problemId: shortId(first.problemNumber),
      markets: list,
      url,
      unsubscribeUrl: `${base}/unsubscribe?token=${token}`,
      settingsUrl: `${base}/account`,
    });
    return {
      ...mail,
      // One click in the mail client (RFC 8058): it POSTs here, without the page.
      headers: {
        'List-Unsubscribe': `<${base}/api/v1/mail/unsubscribe?token=${token}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    };
  };
}
