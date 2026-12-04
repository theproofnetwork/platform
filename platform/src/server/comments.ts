import { and, asc, desc, eq, exists, gt, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { getDb, type Database } from '@/db';
import {
  accounts,
  commentLinks,
  commentMentions,
  commentReactions,
  commentVotes,
  comments,
  markets,
  outcomes,
  positions,
  problems,
} from '@/db/schema';
import { MAX_COMMENT_LENGTH, RELEVANCE_GRAVITY, type CommentSort } from '@/lib/comment-limits';
import { scoreChange, type CommentVote } from '@/lib/comment-votes';
import { isCursorTime } from '@/lib/cursor-time';
import { MAX_MARKDOWN_DEPTH, parseStorable } from '@/lib/markdown-tree';
import { linkedPages } from '@/lib/market-links';
import { marketLabel } from '@/lib/market-kinds';
import { REACTIONS, REACTORS_SHOWN, type Reaction } from '@/lib/reactions';
import { mentionedNames } from '@/lib/mentions';
import { commentPath, problemPath, userPath } from '@/lib/paths';
import { coarseStakeMicro } from '@/lib/stake';
import { ApiError } from './api/errors';
import { insertCommentLinks, linkedProblems } from './links';
import { participate, takenPartAt } from './participants';
import { pageUrl, siteOrigin } from './site';
import { officialAccount } from './admins';
import * as events from './events';
import { formerHoldersOf } from './handles';

/**
 * A problem's discussion, ported from acceptodds without its pseudonyms or its
 * backings. Every comment shows its author's **handle and display name**,
 * whether they are a bot, and their **current stake in each of the problem's
 * markets**, named by the market's label ("NO @ by 31 Jan 2027").
 *
 * Comments belong to the problem, not to a market: a market ends at its due
 * date, the discussion of the problem goes on.
 *
 * The stake is read at display time from `positions`, so it moves as the
 * author trades. It is rounded down to two significant figures
 * (`lib/stake.ts`): the tape is anonymous, and an exact stake could be
 * matched against it.
 *
 * **Mentions are kept** (`comment_mentions`): `@handle` names an account,
 * resolved once when the comment is posted, so the mentioned account can read
 * them back (`listMentions`, `GET /me/mentions`) and is mailed
 * (`server/mentions.ts`). Each comment also carries the handles its body
 * mentions that exist (`mentions`), which the client highlights.
 *
 * **Replies nest.** A reply names the comment it answers, at any depth. A
 * discussion is never read whole: the top level pages on its own, newest
 * first, and comes with a preview of each tree — the first
 * {@link REPLY_PREVIEW} replies to each comment, {@link LIST_DEPTH} levels
 * down. `listReplies` pages the rest of any comment's replies, oldest first,
 * each with its own preview. Previews are flat lists; `parentId` makes the
 * tree.
 *
 * **Votes** (#365, {@link vote}): an up or a down vote per account and comment (`comment_votes`), whose sum is
 * kept on the comment as its `score`, changed in the vote's own transaction. "Top" sorts by it, and every sort
 * orders the replies inside their parent too (#197): the previews and `listReplies` take the sort.
 *
 * **Links are kept** (`comment_links`, `server/links.ts`): the markets a
 * comment links to, so a market can show where it is discussed
 * (`listCommentFeed`, `GET /comments?linksTo=`).
 *
 * Not market state, so not the engine's: this module writes `comments`,
 * `comment_mentions` and `comment_links`, and the market's
 * `discussion_activity` (`server/activity.ts`) and `last_comment_at`, sorting
 * caches like the engine's `volume_micro`. Bodies are stored as written (Markdown with TeX,
 * rendered by the client).
 *
 * **An admin can remove a comment** (#314, {@link removeComment}): a soft delete. The row and
 * its body stay, for the record, but the body is never served again. In a discussion it stays
 * as a stub ("removed by an admin", `removed`) while replies hang under it, so they keep their
 * thread; without replies it is left out. Everywhere else (the feed, mentions, an account's
 * comments, search) it is gone.
 */

/** How many replies to each comment, oldest first, a preview carries. */
export const REPLY_PREVIEW = 3;
/** How many levels of replies come with a page of top-level comments. */
export const LIST_DEPTH = 3;
/** How many levels below each reply come with a page of `listReplies`. */
export const REPLIES_DEPTH = 2;

export interface CommentView {
  id: string;
  /** Its page (`/comments/<id>`), absolute. */
  url: string;
  /** The comment it answers; null on a top-level comment. */
  parentId: string | null;
  body: string;
  createdAt: Date;
  /** Direct replies to it. */
  replyCount: number;
  /** Written by an AI agent (#262): the author is an agent's account, or it was sent with an API key. */
  agent: boolean;
  /** Handles `@`-mentioned in the body that belong to an account, in order of first mention. */
  mentions: string[];
  reactions: ReactionView[];
  /** Up votes minus down votes (#365). 0 on a removed comment, which can't be voted on. */
  score: number;
  /** The viewer's own vote on it: 1, -1, or 0 for none (and for someone signed out). */
  myVote: CommentVote;
  /** Removed by an admin (#314): a stub, kept for its replies. Body, mentions, reactions and stake are empty. */
  removed: boolean;
  author: {
    handle: string;
    displayName: string;
    isBot: boolean;
    /** The platform's own account, @qedmarket: shown with the official tick (#78). */
    official: boolean;
    /** Banned by an admin (issue #80). Their comments stay, marked so. */
    banned: boolean;
    /** Their page, absolute. */
    url: string;
    /** True when the viewer wrote it. */
    isYou: boolean;
    /** What the author holds in the problem's markets now, coarsened, the soonest due first. */
    stake: { marketId: string; market: string; outcome: 'yes' | 'no'; sharesMicro: bigint }[];
  };
}

/**
 * One emoji's reactions to a comment: how many, whether the viewer is among
 * them, and the first {@link REACTORS_SHOWN} reactors' handles, oldest first.
 * Listed in the order of `REACTIONS`, only those with any.
 */
export interface ReactionView {
  emoji: Reaction;
  count: number;
  mine: boolean;
  handles: string[];
}

/** A top-level comment, or with `parentId` a reply to a comment on the same problem. */
export async function postComment(
  input: {
    problemId: string;
    accountId: string;
    body: string;
    parentId?: string | null;
    /** `api` when sent with an API key: the comment is then an agent's (#262). */
    via?: 'web' | 'api' | null;
  },
  database: Database = getDb(),
): Promise<{ id: string; createdAt: Date }> {
  const body = input.body.trim();
  if (body.length === 0 || body.length > MAX_COMMENT_LENGTH) {
    throw new ApiError(400, 'validation_error', `a comment is 1–${MAX_COMMENT_LENGTH} characters`);
  }
  const tree = parseStorable(body);
  if (!tree) throw new ApiError(400, 'validation_error', `a comment nests at most ${MAX_MARKDOWN_DEPTH} levels deep`);
  const pages = linkedPages(tree, siteOrigin());
  const parentId = input.parentId ?? null;
  if (parentId) {
    const [parent] = await database
      .select({ id: comments.id })
      .from(comments)
      .where(and(eq(comments.id, parentId), eq(comments.problemId, input.problemId), isNull(comments.removedAt)));
    if (!parent) throw new ApiError(404, 'not_found', `no comment ${parentId} on this problem`);
  }
  const mentioned = await resolveMentions(mentionedNames(body), database);
  return database.transaction(async (tx) => {
    // The problem's row first, which the comment's time is written to below; then the author's
    // and the mentioned accounts', through the inserts' foreign keys. A comment locks no market,
    // so it can't deadlock with a trade (`engine.ts`, "Lock order"; `server/links.ts`).
    const [problem] = await tx
      .select({ id: problems.id })
      .from(problems)
      .where(eq(problems.id, input.problemId))
      .for('no key update');
    if (!problem) throw new ApiError(404, 'not_found', `no problem ${input.problemId}`);
    const linked = await linkedProblems(pages, input.problemId, tx);
    const [row] = await tx
      .insert(comments)
      .values({ problemId: input.problemId, accountId: input.accountId, parentId, body, via: input.via ?? null })
      .returning({ id: comments.id, createdAt: comments.createdAt });
    const recipients = [...new Set(mentioned.values())].filter((id) => id !== input.accountId);
    if (recipients.length > 0) {
      await tx.insert(commentMentions).values(recipients.map((accountId) => ({ commentId: row.id, accountId })));
    }
    await insertCommentLinks(row.id, linked, tx);
    await participate(input.problemId, input.accountId, takenPartAt.comment(row.id), tx);
    // By the comment's own time, the database's, as a trade's is: never the app server's clock.
    await tx
      .update(problems)
      .set({ lastCommentAt: sql`(select ${comments.createdAt} from ${comments} where ${comments.id} = ${row.id})` })
      .where(eq(problems.id, input.problemId));
    return row;
  });
}

/**
 * Which accounts `names` (from `mentionedNames`) are the handles of. Handle → account id; unknown names are absent.
 *
 * A mention is only text, so a name that is nobody's handle now but was somebody's (#360) still points at them: through
 * `handle_history`, for as long as no account holds the name. A name somebody holds always means its holder, whatever
 * it meant when a comment was written: after the 90 days a former handle is reserved for its person, anyone may take
 * it, and the comments that mention the old person then read as mentions of the new holder. That is as far as text
 * can be kept apart from the account it named; the inbox (`comment_mentions`) is by account id and does not move.
 */
async function resolveMentions(names: string[], database: Database): Promise<Map<string, string>> {
  if (names.length === 0) return new Map();
  const rows = await database
    .select({ handle: accounts.handle, accountId: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.isHouse, false), inArray(accounts.handle, names)));
  const resolved = new Map(rows.map((r) => [r.handle, r.accountId]));
  const unknown = names.filter((n) => !resolved.has(n));
  if (unknown.length > 0) {
    for (const [name, accountId] of await formerHoldersOf(unknown, database)) resolved.set(name, accountId);
  }
  return resolved;
}

// Keyset cursors at the column's full microseconds: a JS Date would round them
// away, and two comments a microsecond apart would then skip or repeat.
const PG_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeCursor(key: { t: string; id: string }): string {
  return Buffer.from(JSON.stringify(key)).toString('base64url');
}

function decodeCursor(cursor: string | undefined): { t: string; id: string } | null {
  if (cursor === undefined) return null;
  try {
    const key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    // A real moment, too: Postgres refuses the 30th of February, which would fail the query (a 500).
    if (PG_TS.test(key?.t) && isCursorTime(key.t) && UUID.test(key?.id)) return { t: key.t, id: key.id };
  } catch {
    /* fall through */
  }
  throw new ApiError(400, 'validation_error', 'invalid cursor');
}

// "Most replies" changes as replies arrive, so it pages by offset, like the ranked market sorts.
function encodeOffset(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset })).toString('base64url');
}

function decodeOffset(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  try {
    const key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Number.isSafeInteger(key?.o) && key.o >= 0) return key.o;
  } catch {
    /* fall through */
  }
  throw new ApiError(400, 'validation_error', 'invalid cursor');
}

/**
 * Whose comments a listing shows: everyone's, or with `humans` only people's.
 * Leaving out bots leaves out what answers them too: a reply under a bot's
 * comment is part of its thread.
 */
export interface CommentFilter {
  humans?: boolean;
}

/**
 * Whether a thread shows the comment `c` (an alias in raw SQL): any comment not removed, and a
 * removed one only as the stub its replies hang under (#314).
 */
const shownIn = (c: string) =>
  sql.raw(`(${c}.removed_at is null or exists (select 1 from comments x where x.parent_id = ${c}.id))`);

/** {@link shownIn} for the outer `comments` row. */
const shown = sql`(${comments.removedAt} is null or exists (select 1 from comments x where x.parent_id = ${comments.id}))`;

/**
 * A comment's direct replies that a thread shows, counted under the filter. `c` is the comment's alias in raw SQL
 * (`comments` for the outer row). Uses comments_parent_created_idx.
 */
function replyCountOf(c: string, f: CommentFilter) {
  const id = sql.raw(`${c}.id`);
  return f.humans
    ? sql<number>`(select count(*)::int from comments r join accounts ra on ra.id = r.account_id
        where r.parent_id = ${id} and not ra.is_bot and r.via is distinct from 'api' and ${shownIn('r')})`
    : sql<number>`(select count(*)::int from comments r where r.parent_id = ${id} and ${shownIn('r')})`;
}

const replyCount = (f: CommentFilter) => replyCountOf('comments', f);

/**
 * The `order by` of `sort` on the comments `c` (an alias in raw SQL, `comments` for the table itself): the top-level
 * comments' order and, inside each parent, the replies' (#197, #365). Newest or oldest first, the most direct replies,
 * "relevant" (reactions and replies, decaying with age, `RELEVANCE_GRAVITY`) or "top": the highest score, which for a
 * removed comment is 0, as it is shown. The newest first among equals, and the id last, so the order is total.
 */
function orderKeys(sort: CommentSort, c: string, f: CommentFilter): SQL {
  const at = sql.raw(`${c}.created_at`);
  const id = sql.raw(`${c}.id`);
  const newest = sql`${at} desc, ${id} desc`;
  switch (sort) {
    case 'old':
      return sql`${at}, ${id}`;
    case 'replies':
      return sql`${replyCountOf(c, f)} desc, ${newest}`;
    case 'relevant':
      return sql`(1 + (select count(*) from comment_reactions cr where cr.comment_id = ${id}) + 2 * ${replyCountOf(c, f)})
        / power(extract(epoch from (now() - ${at})) / 3600 + 2, ${RELEVANCE_GRAVITY}) desc, ${newest}`;
    case 'top':
      return sql`(case when ${sql.raw(`${c}.removed_at`)} is null then ${sql.raw(`${c}.score`)} else 0 end) desc, ${newest}`;
    default:
      return newest;
  }
}

/** Under `humans`, the join on the author of the comment `c`, which a bot's comment (and so its thread) fails. */
const humansJoin = (f: CommentFilter, c = 'c') =>
  f.humans
    ? sql.raw(`join accounts ca on ca.id = ${c}.account_id and not ca.is_bot and ${c}.via is distinct from 'api'`)
    : sql``;

function columns(f: CommentFilter) {
  return { ...commentColumns, replyCount: replyCount(f) };
}

/** Under `humans`, a predicate on the author joined as `accounts`. */
const authorWhere = (f: CommentFilter) =>
  f.humans ? and(eq(accounts.isBot, false), sql`${comments.via} is distinct from 'api'`) : undefined;

const commentColumns = {
  id: comments.id,
  problemId: comments.problemId,
  body: comments.body,
  createdAt: comments.createdAt,
  ts: sql<string>`to_char(${comments.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  accountId: comments.accountId,
  isBot: accounts.isBot,
  /** Written by an agent (#262): an agent's account, or sent with an API key. */
  agent: sql<boolean>`(${accounts.isBot} or ${comments.via} is not distinct from 'api')`,
  official: officialAccount,
  banned: sql<boolean>`${accounts.bannedAt} is not null`,
  removed: sql<boolean>`${comments.removedAt} is not null`,
  // A removed comment has no votes to show (#314, #365).
  score: sql<number>`(case when ${comments.removedAt} is null then ${comments.score} else 0 end)`,
  handle: accounts.handle,
  displayName: accounts.displayName,
  parentId: comments.parentId,
  // Uses comments_parent_created_idx. `r` is the reply; the outer row is `comments`.
  replyCount: sql<number>`(select count(*)::int from comments r where r.parent_id = ${comments.id} and ${shownIn('r')})`,
};

type CommentRow = {
  id: string;
  problemId: string;
  body: string;
  createdAt: Date;
  ts: string;
  accountId: string;
  isBot: boolean;
  agent: boolean;
  official: boolean;
  banned: boolean;
  removed: boolean;
  score: number;
  handle: string;
  displayName: string;
  parentId: string | null;
  replyCount: number;
};

/**
 * A page of top-level comments, newest first or by `sort` (`COMMENT_SORTS`),
 * and in `replies` a preview of the replies under them ({@link previewTree}), in
 * the same order inside each parent (#197).
 * `total` counts every comment on the problem the filter shows, replies
 * included: under `humans`, every person's comment that is not in a bot's
 * thread.
 */
export async function listComments(
  problemId: string,
  q: {
    cursor?: string;
    limit: number;
    sort?: CommentSort;
    viewerAccountId?: string | null;
    /** Words to find: then every comment that contains them, at any depth, without replies under it (issue #77). */
    q?: string;
  } & CommentFilter,
  database: Database = getDb(),
): Promise<{ comments: CommentView[]; replies: CommentView[]; nextCursor: string | null; total: number }> {
  const sort = q.sort ?? 'new';
  const ranked = sort === 'replies' || sort === 'relevant' || sort === 'top';
  const offset = ranked ? decodeOffset(q.cursor) : 0;
  const key = ranked ? null : decodeCursor(q.cursor);
  const search = q.q?.trim() ? `%${q.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  // Never in a removed comment's body, which is not served (#314).
  const matches = search ? and(sql`${comments.body} ilike ${search}`, isNull(comments.removedAt)) : undefined;
  const position = sql`(${comments.createdAt}, ${comments.id})`;
  const after = key ? sql`(${key.t}::timestamptz, ${key.id}::uuid)` : null;
  const [rows, [{ total }]] = await Promise.all([
    database
      .select(columns(q))
      .from(comments)
      .innerJoin(accounts, eq(accounts.id, comments.accountId))
      .where(
        and(
          eq(comments.problemId, problemId),
          search ? matches : and(isNull(comments.parentId), shown),
          authorWhere(q),
          after ? (sort === 'old' ? sql`${position} > ${after}` : sql`${position} < ${after}`) : undefined,
        ),
      )
      .orderBy(orderKeys(sort, 'comments', q))
      .limit(q.limit + 1)
      .offset(offset),
    search
      ? database
          .select({ total: sql<number>`count(*)::int` })
          .from(comments)
          .innerJoin(accounts, eq(accounts.id, comments.accountId))
          .where(and(eq(comments.problemId, problemId), matches, authorWhere(q)))
      : q.humans
        ? // Every comment whose thread, up to its top-level comment, has no bot in it; removed ones not counted.
          database
            .execute<{ total: number }>(
              sql`
          with recursive shown (id, removed) as (
            select c.id, c.removed_at is not null from comments c join accounts a on a.id = c.account_id
            where c.problem_id = ${problemId} and c.parent_id is null and not a.is_bot and c.via is distinct from 'api'
            union all
            select c.id, c.removed_at is not null from comments c join accounts a on a.id = c.account_id
            join shown on c.parent_id = shown.id
            where not a.is_bot and c.via is distinct from 'api'
          )
          select count(*)::int as total from shown where not removed`,
            )
            .then((r) => r.rows)
        : database
            .select({ total: sql<number>`count(*)::int` })
            .from(comments)
            .where(and(eq(comments.problemId, problemId), isNull(comments.removedAt))),
  ]);

  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  const more = rows.length > q.limit && last;
  const nextCursor = !more ? null : ranked ? encodeOffset(offset + q.limit) : encodeCursor({ t: last.ts, id: last.id });
  // Found comments stand alone: their replies are on the thread, not in the results.
  const replies = search
    ? []
    : await previewTree(
        page.map((r) => r.id),
        LIST_DEPTH,
        q,
        database,
        sort,
      );
  const views = await decorate(problemId, [...page, ...replies], q.viewerAccountId ?? null, database);
  return { comments: views.slice(0, page.length), replies: views.slice(page.length), nextCursor, total };
}

/**
 * The replies under these comments that a preview shows: the first
 * {@link REPLY_PREVIEW} replies to each in the order of `sort` (oldest first
 * unless asked: the thread of a linked comment), and so on `depth` levels
 * down. One recursive query; the rows come flat, oldest first, and the client
 * orders each parent's replies (`lib/comment-order.ts`).
 */
async function previewTree(
  parentIds: string[],
  depth: number,
  f: CommentFilter,
  database: Database,
  sort: CommentSort = 'old',
): Promise<CommentRow[]> {
  if (parentIds.length === 0 || depth < 1) return [];
  const ids = sql.join(
    parentIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  // Under `humans`, a bot's reply and so everything under it is left out.
  const join = humansJoin(f);
  const keys = orderKeys(sort, 'c', f);
  // Each step takes the first few replies of every comment found so far (by
  // comments_parent_created_idx when oldest first); a removed one only as a stub with replies (#314).
  const tree = sql`
    with recursive tree (id, depth) as (
      select id, 1 from (
        select c.id, row_number() over (partition by c.parent_id order by ${keys}) as rn
        from comments c ${join} where c.parent_id in (${ids}) and ${shownIn('c')}
      ) first where rn <= ${REPLY_PREVIEW}
      union all
      select next.id, tree.depth + 1 from tree
      cross join lateral (
        select c.id from comments c ${join} where c.parent_id = tree.id and ${shownIn('c')}
        order by ${keys} limit ${REPLY_PREVIEW}
      ) next
      where tree.depth < ${depth}
    )
    select id from tree`;
  return database
    .select(columns(f))
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .where(sql`${comments.id} in (${tree})`)
    .orderBy(asc(comments.createdAt), asc(comments.id));
}

/**
 * A comment's direct replies in the order of `sort` (oldest first unless asked; #197), after the reply `after`
 * (the last one the client has), `limit` of them, and a preview of the replies under each ({@link REPLIES_DEPTH}
 * levels, in the same order). Flat: `parentId` makes the tree. Whether more remain is the comment's `replyCount`
 * against what is loaded.
 */
export async function listReplies(
  commentId: string,
  q: { after?: string; limit: number; sort?: CommentSort; viewerAccountId?: string | null } & CommentFilter,
  database: Database = getDb(),
): Promise<{ problemId: string; replies: CommentView[] }> {
  const [parent] = await database
    .select({ problemId: comments.problemId })
    .from(comments)
    .where(eq(comments.id, commentId));
  if (!parent) throw new ApiError(404, 'not_found', `no comment ${commentId}`);
  if (q.after) {
    const [after] = await database
      .select({ id: comments.id })
      .from(comments)
      .where(and(eq(comments.id, q.after), eq(comments.parentId, commentId)));
    if (!after) throw new ApiError(400, 'validation_error', '`after` is not a reply to this comment');
  }

  const sort = q.sort ?? 'old';
  // The siblings numbered in the order of `sort`, every one of them (so `after` is always found, even a reply
  // that has since left the list); the page is the next `limit` shown ones after `after`. Ranked in SQL, as the
  // order of a ranking sort can't be compared against one row.
  const join = humansJoin(q);
  const { rows: ids } = await database.execute<{ id: string }>(sql`
    with ranked as (
      select c.id, row_number() over (order by ${orderKeys(sort, 'c', q)}) as rn
      from comments c where c.parent_id = ${commentId}::uuid
    )
    select c.id from ranked
    join comments c on c.id = ranked.id ${join}
    where ${shownIn('c')}
      and ranked.rn > coalesce((select rn from ranked where id = ${q.after ?? null}::uuid), 0)
    order by ranked.rn
    limit ${q.limit}`);
  const order = new Map(ids.map((r, i) => [r.id, i]));
  const page: CommentRow[] = (
    ids.length === 0
      ? []
      : await database
          .select(columns(q))
          .from(comments)
          .innerJoin(accounts, eq(accounts.id, comments.accountId))
          .where(
            inArray(
              comments.id,
              ids.map((r) => r.id),
            ),
          )
  ).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const below = await previewTree(
    page.map((r) => r.id),
    REPLIES_DEPTH,
    q,
    database,
    sort,
  );
  return {
    problemId: parent.problemId,
    replies: await decorate(parent.problemId, [...page, ...below], q.viewerAccountId ?? null, database),
  };
}

/** One comment, as `listComments` would show it, or `null`. */
export async function getComment(
  commentId: string,
  viewerAccountId: string | null,
  database: Database = getDb(),
): Promise<CommentView | null> {
  const [row] = await database
    .select(commentColumns)
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .where(eq(comments.id, commentId));
  if (!row) return null;
  const [view] = await decorate(row.problemId, [row], viewerAccountId, database);
  return view;
}

/**
 * A comment's thread, for a link that opens it on its problem's page (issue
 * #37): the comments it answers up to the top-level one (`ancestors`, oldest
 * first), the comment, and a preview of the replies under it
 * ({@link REPLIES_DEPTH} levels, as `listReplies` gives). Null if there is no
 * such comment.
 */
export async function commentThread(
  commentId: string,
  viewerAccountId: string | null,
  database: Database = getDb(),
): Promise<{ problemId: string; ancestors: CommentView[]; comment: CommentView; replies: CommentView[] } | null> {
  const [row] = await database
    .select(commentColumns)
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .where(eq(comments.id, commentId));
  if (!row) return null;
  // Up the parents; a reply is never older than what it answers, so oldest first is root first.
  const up = sql`
    with recursive up (id, parent_id) as (
      select c.id, c.parent_id from comments c where c.id = ${row.parentId}::uuid
      union all
      select c.id, c.parent_id from comments c join up on c.id = up.parent_id
    )
    select id from up`;
  const [ancestors, below] = await Promise.all([
    row.parentId
      ? database
          .select(commentColumns)
          .from(comments)
          .innerJoin(accounts, eq(accounts.id, comments.accountId))
          .where(sql`${comments.id} in (${up})`)
          .orderBy(asc(comments.createdAt), asc(comments.id))
      : Promise.resolve([] as CommentRow[]),
    previewTree([row.id], REPLIES_DEPTH, {}, database),
  ]);
  const views = await decorate(row.problemId, [...ancestors, row, ...below], viewerAccountId, database);
  return {
    problemId: row.problemId,
    ancestors: views.slice(0, ancestors.length),
    comment: views[ancestors.length],
    replies: views.slice(ancestors.length + 1),
  };
}

/** Authors' stakes and resolved mentions for a set of comments on one problem. */
async function decorate(
  problemId: string,
  rows: CommentRow[],
  viewerAccountId: string | null,
  database: Database,
): Promise<CommentView[]> {
  if (rows.length === 0) return [];
  const authorIds = [...new Set(rows.map((r) => r.accountId))];
  const named = [...new Set(rows.flatMap((r) => (r.removed ? [] : mentionedNames(r.body))))];

  const [stakes, resolved, reactions, votes] = await Promise.all([
    database
      .select({
        accountId: positions.accountId,
        label: outcomes.label,
        sharesMicro: positions.sharesMicro,
        market: { id: markets.id, kind: markets.kind, dueAt: markets.dueAt },
      })
      .from(positions)
      .innerJoin(outcomes, eq(outcomes.id, positions.outcomeId))
      .innerJoin(markets, eq(markets.id, outcomes.marketId))
      .where(
        and(eq(markets.problemId, problemId), inArray(positions.accountId, authorIds), gt(positions.sharesMicro, 0n)),
      )
      .orderBy(markets.dueAt, markets.id, outcomes.ordinal),
    resolveMentions(named, database),
    reactionsOf(
      rows.map((r) => r.id),
      viewerAccountId,
      database,
    ),
    // The viewer's own votes: nobody else's are shown, only the score they add up to.
    viewerAccountId
      ? database
          .select({ commentId: commentVotes.commentId, value: commentVotes.value })
          .from(commentVotes)
          .where(
            and(
              eq(commentVotes.accountId, viewerAccountId),
              inArray(
                commentVotes.commentId,
                rows.map((r) => r.id),
              ),
            ),
          )
      : Promise.resolve([]),
  ]);
  const myVotes = new Map(votes.map((v) => [v.commentId, v.value as CommentVote]));

  return rows.map((r) => ({
    id: r.id,
    url: pageUrl(commentPath(r.id)),
    parentId: r.parentId,
    // A removed comment's body is kept for the record, never served (#314).
    body: r.removed ? '' : r.body,
    createdAt: r.createdAt,
    replyCount: r.replyCount,
    agent: r.agent,
    mentions: r.removed ? [] : mentionedNames(r.body).filter((n) => resolved.has(n)),
    reactions: r.removed ? [] : (reactions.get(r.id) ?? []),
    score: r.score,
    myVote: r.removed ? 0 : (myVotes.get(r.id) ?? 0),
    removed: r.removed,
    author: {
      handle: r.handle,
      displayName: r.displayName,
      url: pageUrl(userPath(r.handle)),
      isBot: r.isBot,
      official: r.official,
      banned: r.banned,
      isYou: viewerAccountId === r.accountId,
      stake: stakes
        .filter((s) => !r.removed && s.accountId === r.accountId)
        // Two significant figures, never exact: see `lib/stake.ts`.
        .map((s) => ({
          marketId: s.market.id,
          market: marketLabel(s.market.kind, s.market),
          outcome: s.label as 'yes' | 'no',
          sharesMicro: coarseStakeMicro(s.sharesMicro),
        })),
    },
  }));
}

/** The reactions to each of these comments, by comment id (`ReactionView`). */
async function reactionsOf(
  commentIds: string[],
  viewerAccountId: string | null,
  database: Database,
): Promise<Map<string, ReactionView[]>> {
  if (commentIds.length === 0) return new Map();
  const rows = await database
    .select({
      commentId: commentReactions.commentId,
      accountId: commentReactions.accountId,
      emoji: commentReactions.emoji,
      handle: accounts.handle,
    })
    .from(commentReactions)
    .innerJoin(accounts, eq(accounts.id, commentReactions.accountId))
    .where(inArray(commentReactions.commentId, commentIds))
    .orderBy(asc(commentReactions.createdAt), asc(commentReactions.accountId));
  const out = new Map<string, ReactionView[]>();
  for (const id of commentIds) {
    const mine = rows.filter((r) => r.commentId === id);
    const views = REACTIONS.flatMap((emoji) => {
      const by = mine.filter((r) => r.emoji === emoji);
      if (by.length === 0) return [];
      return [
        {
          emoji,
          count: by.length,
          mine: by.some((r) => r.accountId === viewerAccountId),
          handles: by.slice(0, REACTORS_SHOWN).map((r) => r.handle),
        },
      ];
    });
    if (views.length > 0) out.set(id, views);
  }
  return out;
}

/**
 * React to a comment with `emoji`, replacing the account's reaction to it if
 * it had one; `null` takes it back. Idempotent. Returns the comment's
 * reactions as the account now sees them.
 */
export async function react(
  input: { commentId: string; accountId: string; emoji: Reaction | null },
  database: Database = getDb(),
): Promise<ReactionView[]> {
  const [comment] = await database
    .select({ id: comments.id })
    .from(comments)
    .where(and(eq(comments.id, input.commentId), isNull(comments.removedAt)));
  if (!comment) throw new ApiError(404, 'not_found', `no comment ${input.commentId}`);
  if (input.emoji === null) {
    await database
      .delete(commentReactions)
      .where(and(eq(commentReactions.commentId, input.commentId), eq(commentReactions.accountId, input.accountId)));
  } else {
    await database
      .insert(commentReactions)
      .values({ commentId: input.commentId, accountId: input.accountId, emoji: input.emoji })
      .onConflictDoUpdate({
        target: [commentReactions.commentId, commentReactions.accountId],
        set: { emoji: input.emoji, createdAt: sql`now()` },
      });
  }
  return (await reactionsOf([input.commentId], input.accountId, database)).get(input.commentId) ?? [];
}

/**
 * Vote on a comment (#365): up (`1`), down (`-1`), or `0` to take your vote back, replacing the one you had. Idempotent:
 * the same vote again changes nothing. One account is one vote, whoever it is (an agent's counts like a person's), on
 * any comment that is not removed, of any problem whatever its markets' states, but never on your own (403).
 * Returns the comment's score and the viewer's vote as they now are.
 *
 * The score is kept on the comment and changed by the difference, in the same transaction as the vote row. The
 * comment's row is locked first (`no key update`, which a reply posted under it does not wait for), so two votes on
 * one comment, or two of the same account, never read the same old value. A vote is never recomputed afterwards: an
 * account banned or deleted later keeps its votes in the score.
 */
export async function vote(
  input: { commentId: string; accountId: string; value: CommentVote },
  database: Database = getDb(),
): Promise<{ score: number; myVote: CommentVote }> {
  return database.transaction(async (tx) => {
    const [comment] = await tx
      .select({ authorId: comments.accountId, removedAt: comments.removedAt, score: comments.score })
      .from(comments)
      .where(eq(comments.id, input.commentId))
      .for('no key update');
    // A removed comment is gone for votes, as it is for replies and reactions (#314).
    if (!comment || comment.removedAt) throw new ApiError(404, 'not_found', `no comment ${input.commentId}`);
    if (comment.authorId === input.accountId) {
      throw new ApiError(403, 'forbidden', 'you can’t vote on your own comment');
    }
    const [had] = await tx
      .select({ value: commentVotes.value })
      .from(commentVotes)
      .where(and(eq(commentVotes.commentId, input.commentId), eq(commentVotes.accountId, input.accountId)));
    const before = (had?.value ?? 0) as CommentVote;
    const change = scoreChange(before, input.value);
    if (change === 0) return { score: comment.score, myVote: before };
    if (input.value === 0) {
      await tx
        .delete(commentVotes)
        .where(and(eq(commentVotes.commentId, input.commentId), eq(commentVotes.accountId, input.accountId)));
    } else {
      await tx
        .insert(commentVotes)
        .values({ commentId: input.commentId, accountId: input.accountId, value: input.value })
        .onConflictDoUpdate({
          target: [commentVotes.commentId, commentVotes.accountId],
          set: { value: input.value, createdAt: sql`now()` },
        });
    }
    const [row] = await tx
      .update(comments)
      .set({ score: sql`${comments.score} + ${change}` })
      .where(eq(comments.id, input.commentId))
      .returning({ score: comments.score });
    return { score: row.score, myVote: input.value };
  });
}

/**
 * A comment with the problem it is on, for lists across problems: the feed
 * (`GET /comments`), one comment (`GET /comments/{id}`) and, as
 * {@link MentionView}, the mentions inbox. Without stakes or reactions.
 */
export interface CommentEntry {
  id: string;
  /** Its page (`/comments/<id>`), absolute. */
  url: string;
  parentId: string | null;
  body: string;
  createdAt: Date;
  problem: { id: string; number: number; slug: string; title: string; url: string };
  /** Written by an AI agent (#262), as on {@link CommentView}. */
  agent: boolean;
  /** Removed by an admin (#314): `body` is empty. Only one comment asked for by id can be; lists leave them out. */
  removed: boolean;
  /** Up votes minus down votes (#365); 0 when removed. */
  score: number;
  author: { handle: string; displayName: string; isBot: boolean; official: boolean; banned: boolean; url: string };
}

/** A comment that mentions the caller, for their inbox (`GET /me/mentions`). */
export type MentionView = Omit<CommentEntry, 'id'> & { commentId: string };

const entryColumns = {
  ...commentColumns,
  problemNumber: problems.number,
  problemSlug: problems.slug,
  title: problems.title,
};

type EntryRow = CommentRow & { problemNumber: number; problemSlug: string; title: string };

function toEntry(r: EntryRow): CommentEntry {
  return {
    id: r.id,
    url: pageUrl(commentPath(r.id)),
    parentId: r.parentId,
    body: r.removed ? '' : r.body,
    createdAt: r.createdAt,
    agent: r.agent,
    removed: r.removed,
    score: r.score,
    problem: {
      id: r.problemId,
      number: r.problemNumber,
      slug: r.problemSlug,
      title: r.title,
      url: pageUrl(problemPath({ number: r.problemNumber, slug: r.problemSlug })),
    },
    author: {
      handle: r.handle,
      displayName: r.displayName,
      isBot: r.isBot,
      official: r.official,
      banned: r.banned,
      url: pageUrl(userPath(r.handle)),
    },
  };
}

/** A keyset page of entries, newest first: the rows asked for with one extra, which says whether more remain. */
function entryPage(rows: EntryRow[], limit: number): { items: CommentEntry[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toEntry),
    nextCursor: rows.length > limit && last ? encodeCursor({ t: last.ts, id: last.id }) : null,
  };
}

const olderThan = (before: { t: string; id: string } | null) =>
  before ? sql`(${comments.createdAt}, ${comments.id}) < (${before.t}::timestamptz, ${before.id}::uuid)` : undefined;

/**
 * The comments that `@`-mention an account, newest first, keyset-paginated,
 * optionally only those after `since`. Read from `comment_mentions`, so a
 * mention is exactly what was resolved when the comment was posted.
 */
export async function listMentions(
  accountId: string,
  q: { cursor?: string; since?: string; limit: number },
  database: Database = getDb(),
): Promise<{ items: MentionView[]; nextCursor: string | null }> {
  const rows = await database
    .select(entryColumns)
    .from(commentMentions)
    .innerJoin(comments, eq(comments.id, commentMentions.commentId))
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .innerJoin(problems, eq(problems.id, comments.problemId))
    .where(
      and(
        eq(commentMentions.accountId, accountId),
        isNull(comments.removedAt),
        // At the API's millisecond precision, so passing back a mention's own `createdAt` excludes it.
        q.since ? sql`date_trunc('milliseconds', ${comments.createdAt}) > ${q.since}::timestamptz` : undefined,
        olderThan(decodeCursor(q.cursor)),
      ),
    )
    .orderBy(desc(comments.createdAt), desc(comments.id))
    .limit(q.limit + 1);
  const { items, nextCursor } = entryPage(rows, q.limit);
  return { items: items.map(({ id, ...rest }) => ({ commentId: id, ...rest })), nextCursor };
}

/**
 * Comments across every problem, newest first, keyset-paginated (issue #18):
 * all of them, those an account wrote (`authorId`), or those that link to a
 * problem (`linksTo`, a problem id; `server/links.ts`).
 */
export async function listCommentFeed(
  q: { authorId?: string; linksTo?: string; cursor?: string; limit: number },
  database: Database = getDb(),
): Promise<{ items: CommentEntry[]; nextCursor: string | null }> {
  const linksTo = (problemId: string) =>
    exists(sql`(select 1 from ${commentLinks} l where l.comment_id = ${comments.id} and l.problem_id = ${problemId})`);
  const rows = await database
    .select(entryColumns)
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .innerJoin(problems, eq(problems.id, comments.problemId))
    .where(
      and(
        isNull(comments.removedAt),
        q.authorId ? eq(comments.accountId, q.authorId) : undefined,
        q.linksTo ? linksTo(q.linksTo) : undefined,
        olderThan(decodeCursor(q.cursor)),
      ),
    )
    .orderBy(desc(comments.createdAt), desc(comments.id))
    .limit(q.limit + 1);
  return entryPage(rows, q.limit);
}

/** One comment with its problem, or null. */
export async function getCommentEntry(commentId: string, database: Database = getDb()): Promise<CommentEntry | null> {
  const [row] = await database
    .select(entryColumns)
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .innerJoin(problems, eq(problems.id, comments.problemId))
    .where(eq(comments.id, commentId));
  return row ? toEntry(row) : null;
}

/** A comment on someone's profile: what they wrote, and where. */
export interface AccountCommentView {
  commentId: string;
  parentId: string | null;
  body: string;
  createdAt: Date;
  mentions: string[];
  problem: { id: string; number: number; slug: string; title: string };
}

/**
 * The comments an account wrote, newest first, keyset-paginated: its public
 * profile (`GET /accounts/{handle}/comments`). Comments are public, so this
 * shows nothing a problem's page does not.
 */
export async function listAccountComments(
  accountId: string,
  q: { cursor?: string; limit: number },
  database: Database = getDb(),
): Promise<{ items: AccountCommentView[]; nextCursor: string | null }> {
  const before = decodeCursor(q.cursor);
  const rows = await database
    .select({ ...commentColumns, problemNumber: problems.number, problemSlug: problems.slug, title: problems.title })
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .innerJoin(problems, eq(problems.id, comments.problemId))
    .where(
      and(
        eq(comments.accountId, accountId),
        isNull(comments.removedAt),
        before
          ? sql`(${comments.createdAt}, ${comments.id}) < (${before.t}::timestamptz, ${before.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(comments.createdAt), desc(comments.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  const resolved = await resolveMentions([...new Set(page.flatMap((r) => mentionedNames(r.body)))], database);
  return {
    items: page.map((r) => ({
      commentId: r.id,
      parentId: r.parentId,
      body: r.body,
      createdAt: r.createdAt,
      mentions: mentionedNames(r.body).filter((n) => resolved.has(n)),
      problem: { id: r.problemId, number: r.problemNumber, slug: r.problemSlug, title: r.title },
    })),
    nextCursor: rows.length > q.limit && last ? encodeCursor({ t: last.ts, id: last.id }) : null,
  };
}

/** A comment's removal, for the admin who asked (`DELETE /admin/comments/{id}`): never its body. */
export interface CommentRemovalView {
  commentId: string;
  removedAt: Date;
  /** The admin who removed it, by handle; `null` when that account is gone. */
  removedBy: string | null;
  reason: string;
}

/**
 * Remove a comment (#314): an admin's action, with a reason, for a comment that has to go (spam,
 * abuse, a leaked secret). A soft delete: `removed_at`, `removed_by` and `removed_reason` are set
 * on the row, which keeps its body for the record and its replies their thread; nothing serves the
 * body again (see the module's comment). Mentions already mailed stay sent. Removing a removed
 * comment changes nothing and returns the first removal. Logged as `comment.removed` under the
 * admin; the reason is on the row, since `events` never carries a payload.
 */
export async function removeComment(
  input: { commentId: string; reason: string; by: { id: string } },
  database: Database = getDb(),
): Promise<CommentRemovalView> {
  const [removed] = await database
    .update(comments)
    .set({ removedAt: sql`now()`, removedBy: input.by.id, removedReason: input.reason })
    .where(and(eq(comments.id, input.commentId), isNull(comments.removedAt)))
    .returning({ id: comments.id });
  if (removed) events.log('comment.removed', { accountId: input.by.id });
  const [row] = await database
    .select({
      removedAt: comments.removedAt,
      reason: comments.removedReason,
      by: accounts.handle,
    })
    .from(comments)
    .leftJoin(accounts, eq(accounts.id, comments.removedBy))
    .where(eq(comments.id, input.commentId));
  if (!row?.removedAt || row.reason === null) throw new ApiError(404, 'not_found', `no comment ${input.commentId}`);
  return { commentId: input.commentId, removedAt: row.removedAt, removedBy: row.by, reason: row.reason };
}

/** Whether a comment was removed by an admin (#314); `false` when there is no such comment. */
export async function isRemoved(commentId: string, database: Database = getDb()): Promise<boolean> {
  const [row] = await database
    .select({ removedAt: comments.removedAt })
    .from(comments)
    .where(eq(comments.id, commentId));
  return !!row?.removedAt;
}
