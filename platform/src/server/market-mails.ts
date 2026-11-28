import { and, asc, eq, inArray } from 'drizzle-orm';
import { Pool } from 'pg';
import { getDb } from '@/db';
import { user } from '@/db/auth-schema';
import { accounts, follows, marketMails, markets, outcomes, problems } from '@/db/schema';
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
 * - Queued in `market_mails` by the transaction that resolved the market
 *   (`engine.resolve`), so a rollback sends nothing; {@link sendMarketMails}
 *   sends them after the commit.
 * - One mail per account per problem for the markets that resolved together
 *   (a pass resolves every market it was in time for), however many of them
 *   the account held.
 * - Never to a bot, the house, an address that isn't confirmed, or an account
 *   that turned `market_mail_opt_in` off (on the account page, or with the
 *   link in each mail: `unsubscribe.ts`).
 * - Each recipient has a budget, `market-mail:<account>`,
 *   {@link MARKET_MAIL_BUDGET}; over it nothing is sent.
 *
 * Sending is at most once: a mail is taken off the queue before it is sent,
 * and a failure is logged, never retried, and never fails the caller.
 */
export const MARKET_MAIL_BUDGET: RateLimitConfig = { burst: 20, perSecond: 20 / 86_400 };

/** `holders`: who held shares of the market just before it resolved (resolving zeroes them). */
export async function queueResolutionMail(
  tx: Executor,
  problemId: string,
  marketId: string,
  holders: readonly string[],
): Promise<void> {
  await tx.insert(marketMails).values({ problemId, marketId, holders: [...new Set(holders)] });
}

/**
 * Sends what is queued: called by the cron at the end of every tick and after
 * verdicts are acted on (`worker.ts`). Returns how many mails it sent.
 */
export async function sendMarketMails(database: Db = getDb(), limit = 200): Promise<number> {
  // Taken by whoever deletes them first, so the cron and a verdict never send one twice.
  const ready = database
    .select({ id: marketMails.id })
    .from(marketMails)
    .orderBy(asc(marketMails.id))
    .limit(limit)
    .for('update', { skipLocked: true });
  const taken = await database.delete(marketMails).where(inArray(marketMails.id, ready)).returning();

  const byProblem = new Map<string, { marketIds: string[]; holders: Set<string> }>();
  for (const q of taken) {
    const group = byProblem.get(q.problemId) ?? { marketIds: [], holders: new Set<string>() };
    group.marketIds.push(q.marketId);
    for (const h of q.holders) group.holders.add(h);
    byProblem.set(q.problemId, group);
  }
  let sent = 0;
  for (const [problemId, group] of byProblem) {
    try {
      sent += await mailResolution(problemId, group.marketIds, group.holders, database);
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', msg: 'market mail failed', error: String(err) }));
    }
  }
  return sent;
}

/** The accounts among `ids` that may be mailed, with their login address. */
async function recipients(ids: Iterable<string>, database: Db) {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return [];
  return database
    .select({ accountId: accounts.id, email: user.email })
    .from(accounts)
    .innerJoin(user, eq(user.id, accounts.userId))
    .where(
      and(
        inArray(accounts.id, wanted),
        eq(accounts.marketMailOptIn, true),
        eq(accounts.isBot, false),
        eq(accounts.isHouse, false),
        eq(user.emailVerified, true),
      ),
    )
    .orderBy(asc(accounts.id));
}

/**
 * The pool `database` runs on, for the budget's bucket: the cron has no request to scope a pool
 * to, and outside one `getPool` would make a new one each time.
 */
function poolOf(database: Db): Pool | undefined {
  const client = (database as { $client?: unknown }).$client;
  return client instanceof Pool ? client : undefined;
}

async function mailResolution(
  problemId: string,
  marketIds: string[],
  holders: Set<string>,
  database: Db,
): Promise<number> {
  const [problem] = await database
    .select({ number: problems.number, slug: problems.slug, title: problems.title })
    .from(problems)
    .where(eq(problems.id, problemId));
  if (!problem) return 0;
  const resolved = await database
    .select({ kind: markets.kind, dueAt: markets.dueAt, outcome: outcomes.label })
    .from(markets)
    .innerJoin(outcomes, eq(outcomes.id, markets.resolvedOutcomeId))
    .where(inArray(markets.id, marketIds))
    .orderBy(asc(markets.dueAt));
  if (resolved.length === 0) return 0;
  const list = resolved.map((m) => ({
    label: marketLabel(m.kind, m),
    outcome: m.outcome === 'yes' ? ('yes' as const) : ('no' as const),
  }));
  const followers = await database
    .select({ accountId: follows.accountId })
    .from(follows)
    .where(eq(follows.problemId, problemId));
  const concerned = new Set([...holders, ...followers.map((f) => f.accountId)]);

  const base = siteUrl();
  const url = `${base}${problemPath({ number: problem.number, slug: problem.slug })}`;
  let sent = 0;
  for (const to of await recipients(concerned, database)) {
    if (!(await consume(`market-mail:${to.accountId}`, MARKET_MAIL_BUDGET, poolOf(database))).allowed) continue;
    const token = encodeURIComponent(await unsubscribeToken(to.accountId));
    const mail = renderResolutionMail({
      title: problem.title,
      problemId: shortId(problem.number),
      markets: list,
      url,
      unsubscribeUrl: `${base}/unsubscribe?token=${token}`,
      settingsUrl: `${base}/account`,
    });
    await sendMail({
      to: to.email,
      ...mail,
      // One click in the mail client (RFC 8058): it POSTs here, without the page.
      headers: {
        'List-Unsubscribe': `<${base}/api/v1/mail/unsubscribe?token=${token}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });
    sent += 1;
  }
  return sent;
}
