import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { getDb } from '@/db';
import { user } from '@/db/auth-schema';
import { accounts, marketMailDeliveries, marketMailItems, marketMails, markets, outcomes, problems } from '@/db/schema';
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
 *    (`engine.resolve`), so a rollback sends nothing. One row per market.
 * 2. **Grouped** by {@link sendMarketMails} once a problem has had no new
 *    resolution for {@link MARKET_MAIL_QUIET_MS}, so the markets one pass
 *    resolves go in one mail. Each recipient gets a `market_mail_items` row,
 *    unique per (market, account), in its open delivery for the problem: a
 *    pending one not yet being sent, or a new one. Recipients are filtered as
 *    in `mentions.ts`: opted in, not banned, not a bot or the house, a confirmed
 *    address. Done in SQL, however many holders there are.
 * 3. **At most one mail per account and problem a day**
 *    ({@link MARKET_MAIL_GAP_MS}): a new delivery waits until a day after the
 *    last one went, and what resolves meanwhile joins it. A market resolving
 *    YES by a proof is never held back: that is the news this mail is for.
 * 4. **Sent** {@link MARKET_MAIL_BATCH} at a time, taking turns between
 *    problems, so one problem's thousands of followers don't hold up the rest.
 *    Each delivery takes one mail from its recipient's budget
 *    ({@link MARKET_MAIL_BUDGET}, per kind of mail), once however often it is
 *    tried; over it, it waits until the budget has room again, and is never
 *    dropped. A failed send is tried again after 1, 10 and 60 minutes
 *    ({@link MARKET_MAIL_BACKOFF_MS}), then given up on.
 */
export const MARKET_MAIL_BUDGET: RateLimitConfig = { burst: 20, perSecond: 20 / 86_400 };
export const MARKET_MAIL_BATCH = 50;
/** How long to wait before each retry of a failed send. */
export const MARKET_MAIL_BACKOFF_MS = [60_000, 10 * 60_000, 60 * 60_000] as const;
/** The first try and one after each wait. */
export const MARKET_MAIL_TRIES = MARKET_MAIL_BACKOFF_MS.length + 1;
/** At most one mail per account and problem in this time, unless a proof passed. */
export const MARKET_MAIL_GAP_MS = 86_400_000;
/** A problem's resolutions are grouped once it has had none for this long. */
export const MARKET_MAIL_QUIET_MS = 30_000;
/** A claim this old is taken to have crashed, and its delivery is tried again. */
const CLAIM_MS = 10 * 60_000;
/** Finished mails are kept this long, as a record, then deleted. */
const KEEP_MS = 7 * 86_400_000;
/** How many queued resolutions one run groups. */
const GROUP_ROWS = 1000;

/**
 * `holders`: who held shares of the market just before it resolved (resolving zeroes them).
 * `byProof`: it resolved YES because a proof passed.
 */
export async function queueResolutionMail(
  tx: Executor,
  problemId: string,
  marketId: string,
  holders: readonly string[],
  byProof = false,
): Promise<void> {
  await tx
    .insert(marketMails)
    .values({ problemId, marketId, holders: [...new Set(holders)], byProof })
    .onConflictDoNothing();
}

/** Who may get a market mail now, as in `mentions.ts`. */
const mailable = and(
  eq(accounts.marketMailOptIn, true),
  isNull(accounts.bannedAt),
  // Deleting (#360): from the request on, no mail.
  isNull(accounts.deletionRequestedAt),
  eq(accounts.isBot, false),
  eq(accounts.isHouse, false),
  eq(user.emailVerified, true),
);

/**
 * Groups what was queued, then sends the next {@link MARKET_MAIL_BATCH} mails that are due. Called by
 * the cron at the end of every tick and after verdicts are acted on (`worker.ts`). Returns how many
 * it sent.
 */
export async function sendMarketMails(database: Db = getDb(), now: Date = new Date()): Promise<number> {
  await groupQueued(database, now);
  const sent = await sendBatch(database, now);
  const old = new Date(now.getTime() - KEEP_MS);
  await database.execute(sql`
    delete from market_mail_deliveries
    where status <> 'pending' and coalesce(sent_at, created_at) < ${old}`);
  await database.execute(sql`delete from market_mails where grouped_at < ${old}`);
  return sent;
}

const at = (d: Date) => sql`${d.toISOString()}::timestamptz`;

/** The queued resolutions become items of deliveries. One transaction: all or nothing. */
async function groupQueued(database: Db, now: Date): Promise<void> {
  await database.transaction(async (tx) => {
    // One grouper at a time: two could each open a delivery for the same account and problem.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('market_mails.group'))`);
    const quietSince = new Date(now.getTime() - MARKET_MAIL_QUIET_MS);
    const queued = await tx.execute<{ id: string }>(sql`
      update market_mails m set grouped_at = ${at(now)}
      where m.grouped_at is null and m.id in (
        select w.id from market_mails w
        where w.grouped_at is null and not exists (
          select 1 from market_mails y
          where y.problem_id = w.problem_id and y.grouped_at is null and y.created_at > ${at(quietSince)})
        order by w.id
        limit ${GROUP_ROWS}
        for update skip locked)
      returning m.id`);
    if (queued.rows.length === 0) return;
    const ids = sql`${`{${queued.rows.map((r) => String(r.id)).join(',')}}`}::bigint[]`;
    const gap = sql`${`${MARKET_MAIL_GAP_MS} milliseconds`}::interval`;
    await tx.execute(sql`
      with recipients as (
        select distinct c.account_id, q.market_id, q.problem_id, q.by_proof
        from market_mails q
        cross join lateral (
          select unnest(q.holders) as account_id
          union
          select f.account_id from follows f where f.problem_id = q.problem_id
        ) c
        join ${accounts} on ${accounts.id} = c.account_id
        join ${user} on ${user.id} = ${accounts.userId}
        where q.id = any(${ids}) and ${mailable}
      ), pairs as (
        select account_id, problem_id, bool_or(by_proof) as urgent
        from recipients group by account_id, problem_id
      ), open as (
        -- Not yet being sent, so what it lists can still grow. Locked, so no sender claims it meanwhile.
        select d.id, d.account_id, d.problem_id
        from market_mail_deliveries d
        join pairs p on p.account_id = d.account_id and p.problem_id = d.problem_id
        where d.status = 'pending' and d.claimed_at is null
        for update of d
      ), made as (
        insert into market_mail_deliveries (account_id, problem_id, next_try_at)
        select p.account_id, p.problem_id,
          case when p.urgent then ${at(now)}
          else greatest(${at(now)}, (
            select max(coalesce(s.sent_at, s.claimed_at)) + ${gap}
            from market_mail_deliveries s
            where s.account_id = p.account_id and s.problem_id = p.problem_id
              and (s.status = 'sent' or (s.status = 'pending' and s.claimed_at is not null))))
          end
        from pairs p
        where not exists (select 1 from open o where o.account_id = p.account_id and o.problem_id = p.problem_id)
        returning id, account_id, problem_id
      ), hurried as (
        update market_mail_deliveries d set next_try_at = least(d.next_try_at, ${at(now)})
        from open o
        join pairs p on p.account_id = o.account_id and p.problem_id = o.problem_id
        where d.id = o.id and p.urgent
      ), targets as (
        select id, account_id, problem_id from open
        union all
        select id, account_id, problem_id from made
      )
      insert into market_mail_items (market_id, account_id, delivery_id)
      select distinct on (r.market_id, r.account_id) r.market_id, r.account_id, t.id
      from recipients r
      join targets t on t.account_id = r.account_id and t.problem_id = r.problem_id
      order by r.market_id, r.account_id, t.id
      on conflict do nothing`);
  });
}

type Claimed = { id: string; account_id: string; kind: 'resolution'; tries: number; budgeted: boolean };

/** Claims the next due deliveries, counting a try, and sends each on its own. */
async function sendBatch(database: Db, now: Date): Promise<number> {
  const stale = new Date(now.getTime() - CLAIM_MS);
  // Claimed on its last try and never finished: given up on, since that send may have gone out.
  await database.execute(sql`
    update market_mail_deliveries set status = 'failed', claimed_at = null
    where status = 'pending' and tries >= ${MARKET_MAIL_TRIES} and claimed_at < ${at(stale)}`);
  const claimable = sql`status = 'pending' and next_try_at <= ${at(now)} and tries < ${MARKET_MAIL_TRIES}
    and (claimed_at is null or claimed_at < ${at(stale)})`;
  // Turns: the first due delivery of every problem, then the second of each, and so on.
  const claimed = await database.execute<Claimed>(sql`
    update market_mail_deliveries d set claimed_at = ${at(now)}, tries = d.tries + 1
    from (
      select x.id from market_mail_deliveries x
      where x.id in (
        select l.id
        from (select distinct problem_id from market_mail_deliveries where ${claimable}) p
        cross join lateral (
          select q.id, row_number() over (order by q.id) as turn
          from market_mail_deliveries q
          where q.problem_id = p.problem_id and ${claimable}
          order by q.id
          limit ${MARKET_MAIL_BATCH}
        ) l
        order by l.turn, l.id
        limit ${MARKET_MAIL_BATCH}
      ) and ${claimable}
      for update skip locked
    ) next
    where d.id = next.id
    returning d.id, d.account_id, d.kind, d.tries, d.budgeted`);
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
  const mails = await mailsOf(
    claimed.rows.map((d) => BigInt(d.id)),
    database,
  );

  let sent = 0;
  for (const d of claimed.rows) {
    const id = BigInt(d.id);
    try {
      const email = emails.get(d.account_id);
      const mail = mails.get(d.id);
      if (!email || !mail) {
        await finish(database, id, 'skipped');
        continue;
      }
      if (!d.budgeted) {
        const budget = await consume(`market-mail:${d.kind}:${d.account_id}`, MARKET_MAIL_BUDGET, poolOf(database));
        if (!budget.allowed) {
          // Over its budget: it waits for room, without counting a try. What resolves meanwhile joins it.
          await update(database, id, {
            claimedAt: null,
            tries: sql`${marketMailDeliveries.tries} - 1`,
            nextTryAt: new Date(now.getTime() + Math.max(1, budget.retryAfterSeconds) * 1000),
          });
          continue;
        }
        await update(database, id, { budgeted: true });
      }
      await sendMail({ to: email, ...(await mail(d.account_id)) });
    } catch (err) {
      log('market mail failed', d, err);
      // Tried again later, waiting longer each time, until it has failed MARKET_MAIL_TRIES times.
      await (
        d.tries >= MARKET_MAIL_TRIES
          ? finish(database, id, 'failed')
          : update(database, id, {
              claimedAt: null,
              nextTryAt: new Date(now.getTime() + MARKET_MAIL_BACKOFF_MS[d.tries - 1]),
            })
      ).catch((e: unknown) => log('market mail: could not record the failure', d, e));
      continue;
    }
    // Sent. Failing to record that must not count as a failed send, or it would go out again at once.
    sent += 1;
    await finish(database, id, 'sent', now)
      .catch(() => finish(database, id, 'sent', now))
      .catch((e: unknown) => log('market mail sent, but not recorded', d, e));
  }
  return sent;
}

function log(msg: string, d: Claimed, err: unknown): void {
  console.error(JSON.stringify({ level: 'error', msg, deliveryId: d.id, tries: d.tries, error: String(err) }));
}

async function update(database: Db, id: bigint, set: PgUpdateSetSource<typeof marketMailDeliveries>): Promise<void> {
  await database.update(marketMailDeliveries).set(set).where(eq(marketMailDeliveries.id, id));
}

async function finish(
  database: Db,
  id: bigint,
  status: Exclude<typeof marketMailDeliveries.$inferSelect.status, 'pending'>,
  sentAt?: Date,
): Promise<void> {
  await update(database, id, { status, claimedAt: null, sentAt: sentAt ?? null });
}

/**
 * The pool `database` runs on, for the budget's bucket: the cron has no request to scope a pool
 * to, and outside one `getPool` would make a new one each time.
 */
function poolOf(database: Db): Pool | undefined {
  const client = (database as { $client?: unknown }).$client;
  return client instanceof Pool ? client : undefined;
}

/**
 * Each delivery's mail, for its recipient (only the unsubscribe link differs): the markets it lists,
 * by due date. A delivery with nothing left to list has none.
 */
async function mailsOf(deliveryIds: bigint[], database: Db) {
  const rows = await mailRows(deliveryIds, database);
  const byDelivery = new Map<string, MailRow[]>();
  for (const r of rows) {
    const key = String(r.deliveryId);
    byDelivery.set(key, [...(byDelivery.get(key) ?? []), r]);
  }
  const base = siteUrl();
  return new Map(
    [...byDelivery].map(([key, list]) => [key, (accountId: string) => mailFor(list, accountId, base)] as const),
  );
}

function mailRows(deliveryIds: bigint[], database: Db) {
  return database
    .select({
      deliveryId: marketMailItems.deliveryId,
      problemNumber: problems.number,
      problemSlug: problems.slug,
      title: problems.title,
      kind: markets.kind,
      dueAt: markets.dueAt,
      outcome: outcomes.label,
    })
    .from(marketMailItems)
    .innerJoin(markets, eq(markets.id, marketMailItems.marketId))
    .innerJoin(problems, eq(problems.id, markets.problemId))
    .innerJoin(outcomes, eq(outcomes.id, markets.resolvedOutcomeId))
    .where(inArray(marketMailItems.deliveryId, deliveryIds))
    .orderBy(asc(markets.dueAt), asc(markets.id));
}

type MailRow = Awaited<ReturnType<typeof mailRows>>[number];

async function mailFor(rows: MailRow[], accountId: string, base: string) {
  const [first] = rows;
  const token = encodeURIComponent(await unsubscribeToken(accountId));
  const mail = renderResolutionMail({
    title: first.title,
    problemId: shortId(first.problemNumber),
    markets: rows.map((m) => ({
      label: marketLabel(m.kind, m),
      outcome: m.outcome === 'yes' ? ('yes' as const) : ('no' as const),
    })),
    url: `${base}${problemPath({ number: first.problemNumber, slug: first.problemSlug })}`,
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
}
