import { and, eq, isNull } from 'drizzle-orm';
import { getDb, type Database } from '@/db';
import { user } from '@/db/auth-schema';
import { accounts, commentMentions, comments, problems } from '@/db/schema';
import { problemPath } from '@/lib/links';
import { renderMentionMail } from '@/lib/mention-mail';
import * as events from './events';
import { sendMail } from './mail';
import { consume, type RateLimitConfig } from './ratelimit';
import { siteUrl } from './site';

/**
 * Mail the people a comment `@`-mentions: one mail per account in its
 * `comment_mentions` rows (`server/comments.ts`), to the login address.
 *
 * Not to the author mentioning themself (never recorded), a bot, an account
 * that turned `mention_mail_opt_in` off, a banned one (issue #80), or one whose
 * address is unverified.
 * Each recipient has a budget, `mention-mail:<account>`,
 * {@link MENTION_MAIL_BUDGET}: over it the mention still shows on the page
 * and in `GET /me/mentions`, and nothing is sent. Without it anyone could
 * fill an inbox by posting `@handle` over and over.
 *
 * Called after the comment is committed and never awaited by the request:
 * like `events.log`, a mail failure must never fail the post. Reads, and
 * writes only rate-limit buckets.
 */
export const MENTION_MAIL_BUDGET: RateLimitConfig = { burst: 10, perSecond: 10 / 86_400 };

export async function mailMentions(commentId: string, database: Database = getDb()): Promise<number> {
  const [c] = await database
    .select({
      body: comments.body,
      handle: accounts.handle,
      displayName: accounts.displayName,
      problemNumber: problems.number,
      problemSlug: problems.slug,
      title: problems.title,
    })
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .innerJoin(problems, eq(problems.id, comments.problemId))
    // Not once an admin removed it (#314), should that come first.
    .where(and(eq(comments.id, commentId), isNull(comments.removedAt)));
  if (!c) return 0;

  const recipients = await database
    .select({ accountId: accounts.id, handle: accounts.handle, email: user.email })
    .from(commentMentions)
    .innerJoin(accounts, eq(accounts.id, commentMentions.accountId))
    .innerJoin(user, eq(user.id, accounts.userId))
    .where(
      and(
        eq(commentMentions.commentId, commentId),
        eq(accounts.mentionMailOptIn, true),
        eq(accounts.isBot, false),
        eq(accounts.isHouse, false),
        isNull(accounts.bannedAt),
        // Deleting (#360): from the request on, no mail.
        isNull(accounts.deletionRequestedAt),
        eq(user.emailVerified, true),
      ),
    );

  const base = siteUrl();
  let sent = 0;
  for (const r of recipients) {
    if (!(await consume(`mention-mail:${r.accountId}`, MENTION_MAIL_BUDGET)).allowed) continue;
    const mail = renderMentionMail({
      from: { displayName: c.displayName, handle: c.handle },
      to: r.handle,
      title: c.title,
      body: c.body,
      url: `${base}${problemPath({ number: c.problemNumber, slug: c.problemSlug })}`,
      settingsUrl: `${base}/account`,
    });
    await sendMail({ to: r.email, ...mail });
    events.log('comment.mention_mailed', { accountId: r.accountId });
    sent += 1;
  }
  return sent;
}
