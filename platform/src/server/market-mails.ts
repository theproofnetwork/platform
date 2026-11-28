import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { getDb } from '@/db';
import { user } from '@/db/auth-schema';
import { accounts, follows, marketMails, markets, outcomes, positions, problems, submissions } from '@/db/schema';
import { problemPath, submissionPath } from '@/lib/paths';
import { marketLabel } from '@/lib/market-kinds';
import { renderResolutionMail, renderSubmissionMail } from '@/lib/market-mail';
import { shortId } from '@/lib/problem-numbers';
import type { Db, Executor } from './ledger';
import { sendMail } from './mail';
import { consume, type RateLimitConfig } from './ratelimit';
import { siteUrl } from './site';
import { unsubscribeToken } from './unsubscribe';

/**
 * Mail to the people a problem concerns when a proof is submitted on it or
 * some of its markets resolve (issue #94): those who hold shares in one of its
 * markets and those who follow it.
 *
 * - Queued in `market_mails` by the transaction that made the submission
 *   (`submissions.ts`) or resolved the market (`engine.resolve`), so a
 *   rollback sends nothing; {@link sendMarketMails} sends them after the commit.
 * - One mail per account per event: a proof submitted, or the markets of a
 *   problem that resolved together (a pass resolves every market it was in
 *   time for), however many of them the account held.
 * - Never to the one who submitted the proof, a bot, the house, an address
 *   that isn't confirmed, or an account that turned `market_mail_opt_in` off
 *   (on the account page, or with the link in each mail: `unsubscribe.ts`).
 * - Each recipient has a budget, `market-mail:<account>`,
 *   {@link MARKET_MAIL_BUDGET}; over it nothing is sent.
 *
 * Sending is at most once: a mail is taken off the queue before it is sent,
 * and a failure is logged, never retried, and never fails the caller.
 */
export const MARKET_MAIL_BUDGET: RateLimitConfig = { burst: 20, perSecond: 20 / 86_400 };

export async function queueSubmissionMail(tx: Executor, problemId: string, submissionId: string): Promise<void> {
  await tx.insert(marketMails).values({ kind: 'submission', problemId, submissionId });
}

/** `holders`: who held shares of the market just before it resolved (resolving zeroes them). */
export async function queueResolutionMail(
  tx: Executor,
  problemId: string,
  marketId: string,
  holders: readonly string[],
): Promise<void> {
  await tx.insert(marketMails).values({ kind: 'resolution', problemId, marketId, holders: [...new Set(holders)] });
}

type Queued = typeof marketMails.$inferSelect;

/**
 * Sends what is queued: called after a submission is made, after markets are
 * settled, and every minute by the cron, which also picks up submissions whose
 * repository was still being copied. Returns how many mails it sent.
 */
export async function sendMarketMails(database: Db = getDb(), limit = 200): Promise<number> {
  // Taken by whoever deletes them first; a mail for a submission still being copied waits, and goes
  // with its submission if that is refused.
  const ready = database
    .select({ id: marketMails.id })
    .from(marketMails)
    .where(
      sql`not exists (select 1 from ${submissions} s where s.id = ${marketMails.submissionId} and s.status = 'snapshotting')`,
    )
    .orderBy(asc(marketMails.id))
    .limit(limit)
    .for('update', { skipLocked: true });
  const taken = await database.delete(marketMails).where(inArray(marketMails.id, ready)).returning();
  if (taken.length === 0) return 0;

  let sent = 0;
  const resolutions = new Map<string, Queued[]>();
  for (const q of taken) {
    if (q.kind === 'resolution') resolutions.set(q.problemId, [...(resolutions.get(q.problemId) ?? []), q]);
  }
  for (const q of taken) {
    if (q.kind !== 'submission' || !q.submissionId) continue;
    sent += await guarded(() => mailSubmission(q.problemId, q.submissionId!, database));
  }
  for (const [problemId, rows] of resolutions) {
    const holders = new Set(rows.flatMap((r) => r.holders));
    const marketIds = rows.flatMap((r) => r.marketId ?? []);
    sent += await guarded(() => mailResolution(problemId, marketIds, holders, database));
  }
  return sent;
}

async function guarded(work: () => Promise<number>): Promise<number> {
  try {
    return await work();
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'market mail failed', error: String(err) }));
    return 0;
  }
}

async function problemOf(problemId: string, database: Db) {
  const [p] = await database
    .select({ number: problems.number, slug: problems.slug, title: problems.title })
    .from(problems)
    .where(eq(problems.id, problemId));
  return p;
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

async function followersOf(problemId: string, database: Db): Promise<string[]> {
  const rows = await database
    .select({ accountId: follows.accountId })
    .from(follows)
    .where(eq(follows.problemId, problemId));
  return rows.map((r) => r.accountId);
}

/** Accounts holding shares in any market of the problem now. */
async function holdersOf(problemId: string, database: Db): Promise<string[]> {
  const rows = await database
    .selectDistinct({ accountId: positions.accountId })
    .from(positions)
    .innerJoin(outcomes, eq(outcomes.id, positions.outcomeId))
    .innerJoin(markets, eq(markets.id, outcomes.marketId))
    .where(and(eq(markets.problemId, problemId), gt(positions.sharesMicro, 0n)));
  return rows.map((r) => r.accountId);
}

/**
 * The pool `database` runs on, for the budget's bucket: the cron has no request to scope a pool
 * to, and outside one `getPool` would make a new one each time.
 */
function poolOf(database: Db): Pool | undefined {
  const client = (database as { $client?: unknown }).$client;
  return client instanceof Pool ? client : undefined;
}

async function deliver(
  database: Db,
  to: { accountId: string; email: string },
  render: (links: { unsubscribeUrl: string; settingsUrl: string }) => {
    subject: string;
    text: string;
    html: string;
  },
): Promise<boolean> {
  if (!(await consume(`market-mail:${to.accountId}`, MARKET_MAIL_BUDGET, poolOf(database))).allowed) return false;
  const base = siteUrl();
  const token = encodeURIComponent(await unsubscribeToken(to.accountId));
  const mail = render({ unsubscribeUrl: `${base}/unsubscribe?token=${token}`, settingsUrl: `${base}/account` });
  await sendMail({
    to: to.email,
    ...mail,
    // One click in the mail client (RFC 8058): it POSTs here, without the page.
    headers: {
      'List-Unsubscribe': `<${base}/api/v1/mail/unsubscribe?token=${token}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  });
  return true;
}

async function mailSubmission(problemId: string, submissionId: string, database: Db): Promise<number> {
  const [s] = await database
    .select({ accountId: submissions.accountId, handle: accounts.handle, displayName: accounts.displayName })
    .from(submissions)
    .innerJoin(accounts, eq(accounts.id, submissions.accountId))
    .where(eq(submissions.id, submissionId));
  const problem = await problemOf(problemId, database);
  if (!s || !problem) return 0;
  const concerned = new Set([...(await holdersOf(problemId, database)), ...(await followersOf(problemId, database))]);
  concerned.delete(s.accountId);
  const base = siteUrl();
  let sent = 0;
  for (const to of await recipients(concerned, database)) {
    const ok = await deliver(database, to, (links) =>
      renderSubmissionMail({
        ...links,
        title: problem.title,
        problemId: shortId(problem.number),
        by: { displayName: s.displayName, handle: s.handle },
        url: `${base}${submissionPath(submissionId)}`,
      }),
    );
    if (ok) sent += 1;
  }
  return sent;
}

async function mailResolution(
  problemId: string,
  marketIds: string[],
  holders: Set<string>,
  database: Db,
): Promise<number> {
  const problem = await problemOf(problemId, database);
  if (!problem || marketIds.length === 0) return 0;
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
  const concerned = new Set([...holders, ...(await followersOf(problemId, database))]);
  const base = siteUrl();
  let sent = 0;
  for (const to of await recipients(concerned, database)) {
    const ok = await deliver(database, to, (links) =>
      renderResolutionMail({
        ...links,
        title: problem.title,
        problemId: shortId(problem.number),
        markets: list,
        url: `${base}${problemPath({ number: problem.number, slug: problem.slug })}`,
      }),
    );
    if (ok) sent += 1;
  }
  return sent;
}
