import { and, asc, desc, eq, exists, gt, inArray, isNull, sql } from 'drizzle-orm';
import { getDb, type Database } from '@/db';
import {
  accounts,
  commentLinks,
  commentMentions,
  comments,
  markets,
  outcomes,
  positions,
  challenges,
} from '@/db/schema';
import { MAX_COMMENT_LENGTH, type CommentSort } from '@/lib/comment-limits';
import { MAX_MARKDOWN_DEPTH, parseStorable } from '@/lib/markdown-tree';
import { linkedPages } from '@/lib/market-links';
import { mentionedNames } from '@/lib/mentions';
import { commentPath, marketPath, userPath } from '@/lib/paths';
import { coarseStakeMicro } from '@/lib/stake';
import { ApiError } from './api/errors';
import { insertCommentLinks, lockLinkedMarkets } from './links';
import { participate, takenPartAt } from './participants';
import { siteOrigin, siteUrl } from './site';

/**
 * Market discussion, ported from acceptodds without its pseudonyms or its
 * backings. Every comment shows its author's **handle and display name**,
 * whether they are a bot, and their **current stake in that market**.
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
 * **Links are kept** (`comment_links`, `server/links.ts`): the markets a
 * comment links to, so a market can show where it is discussed
 * (`listCommentFeed`, `GET /comments?linksTo=`).
 *
 * Not market state, so not the engine's: this module writes `comments`,
 * `comment_mentions` and `comment_links`, and the market's
 * `discussion_activity` (`server/activity.ts`) and `last_comment_at`, sorting
 * caches like the engine's `volume_micro`. Bodies are stored as written (Markdown with TeX,
 * rendered by the client).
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
  /** Handles `@`-mentioned in the body that belong to an account, in order of first mention. */
  mentions: string[];
  author: {
    handle: string;
    displayName: string;
    isBot: boolean;
    /** Their page, absolute. */
    url: string;
    /** True when the viewer wrote it. */
    isYou: boolean;
    /** What the author holds in this market now, coarsened. */
    stake: { outcome: 'yes' | 'no'; sharesMicro: bigint }[];
  };
}

/** A top-level comment, or with `parentId` a reply to a comment on the same market. */
export async function postComment(
  input: { marketId: string; accountId: string; body: string; parentId?: string | null },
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
      .where(and(eq(comments.id, parentId), eq(comments.marketId, input.marketId)));
    if (!parent) throw new ApiError(404, 'not_found', `no comment ${parentId} on this market`);
  }
  const mentioned = await resolveMentions(mentionedNames(body), database);
  return database.transaction(async (tx) => {
    // Market rows before account rows, as the engine takes them (`engine.ts`, "Lock order"):
    // this market's, then those the comment links to, and only then the author's and the
    // mentioned accounts', through the inserts' foreign keys.
    const [market] = await tx
      .select({ challengeId: markets.challengeId })
      .from(markets)
      .where(eq(markets.id, input.marketId))
      .for('no key update');
    if (!market) throw new ApiError(404, 'not_found', `no market ${input.marketId}`);
    const linked = await lockLinkedMarkets(pages, market.challengeId, tx);
    const [row] = await tx
      .insert(comments)
      .values({ marketId: input.marketId, accountId: input.accountId, parentId, body })
      .returning({ id: comments.id, createdAt: comments.createdAt });
    const recipients = [...new Set(mentioned.values())].filter((id) => id !== input.accountId);
    if (recipients.length > 0) {
      await tx.insert(commentMentions).values(recipients.map((accountId) => ({ commentId: row.id, accountId })));
    }
    await insertCommentLinks(row.id, linked, tx);
    await participate(input.marketId, input.accountId, takenPartAt.comment(row.id), tx);
    // By the comment's own time, the database's, as a trade's is: never the app server's clock.
    await tx
      .update(markets)
      .set({ lastCommentAt: sql`(select ${comments.createdAt} from ${comments} where ${comments.id} = ${row.id})` })
      .where(eq(markets.id, input.marketId));
    return row;
  });
}

/** Which accounts `names` (from `mentionedNames`) are the handles of. Handle → account id; unknown names are absent. */
async function resolveMentions(names: string[], database: Database): Promise<Map<string, string>> {
  if (names.length === 0) return new Map();
  const rows = await database
    .select({ handle: accounts.handle, accountId: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.isHouse, false), inArray(accounts.handle, names)));
  return new Map(rows.map((r) => [r.handle, r.accountId]));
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
    if (PG_TS.test(key?.t) && UUID.test(key?.id)) return { t: key.t, id: key.id };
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

const commentColumns = {
  id: comments.id,
  marketId: comments.marketId,
  body: comments.body,
  createdAt: comments.createdAt,
  ts: sql<string>`to_char(${comments.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  accountId: comments.accountId,
  isBot: accounts.isBot,
  handle: accounts.handle,
  displayName: accounts.displayName,
  parentId: comments.parentId,
  // Uses comments_parent_created_idx. `r` is the reply; the outer row is `comments`.
  replyCount: sql<number>`(select count(*)::int from comments r where r.parent_id = ${comments.id})`,
};

type CommentRow = {
  id: string;
  marketId: string;
  body: string;
  createdAt: Date;
  ts: string;
  accountId: string;
  isBot: boolean;
  handle: string;
  displayName: string;
  parentId: string | null;
  replyCount: number;
};

/**
 * A page of top-level comments, newest first or by `sort` (`COMMENT_SORTS`),
 * and in `replies` a preview of the replies under them ({@link previewTree}).
 * `total` counts every comment on the market, replies included.
 */
export async function listComments(
  marketId: string,
  q: { cursor?: string; limit: number; sort?: CommentSort; viewerAccountId?: string | null },
  database: Database = getDb(),
): Promise<{ comments: CommentView[]; replies: CommentView[]; nextCursor: string | null; total: number }> {
  const sort = q.sort ?? 'new';
  const offset = sort === 'replies' ? decodeOffset(q.cursor) : 0;
  const key = sort === 'replies' ? null : decodeCursor(q.cursor);
  const position = sql`(${comments.createdAt}, ${comments.id})`;
  const after = key ? sql`(${key.t}::timestamptz, ${key.id}::uuid)` : null;
  const [rows, [{ total }]] = await Promise.all([
    database
      .select(commentColumns)
      .from(comments)
      .innerJoin(accounts, eq(accounts.id, comments.accountId))
      .where(
        and(
          eq(comments.marketId, marketId),
          isNull(comments.parentId),
          after ? (sort === 'old' ? sql`${position} > ${after}` : sql`${position} < ${after}`) : undefined,
        ),
      )
      .orderBy(
        ...(sort === 'old'
          ? [asc(comments.createdAt), asc(comments.id)]
          : sort === 'replies'
            ? [desc(commentColumns.replyCount), desc(comments.createdAt), desc(comments.id)]
            : [desc(comments.createdAt), desc(comments.id)]),
      )
      .limit(q.limit + 1)
      .offset(offset),
    database
      .select({ total: sql<number>`count(*)::int` })
      .from(comments)
      .where(eq(comments.marketId, marketId)),
  ]);

  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  const more = rows.length > q.limit && last;
  const nextCursor = !more
    ? null
    : sort === 'replies'
      ? encodeOffset(offset + q.limit)
      : encodeCursor({ t: last.ts, id: last.id });
  const replies = await previewTree(
    page.map((r) => r.id),
    LIST_DEPTH,
    database,
  );
  const views = await decorate(marketId, [...page, ...replies], q.viewerAccountId ?? null, database);
  return { comments: views.slice(0, page.length), replies: views.slice(page.length), nextCursor, total };
}

/**
 * The replies under these comments that a preview shows: the first
 * {@link REPLY_PREVIEW} replies to each, oldest first, and so on `depth`
 * levels down. One recursive query; flat, oldest first.
 */
async function previewTree(parentIds: string[], depth: number, database: Database): Promise<CommentRow[]> {
  if (parentIds.length === 0 || depth < 1) return [];
  const ids = sql.join(
    parentIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  // Each step takes the first few replies of every comment found so far, by
  // comments_parent_created_idx.
  const tree = sql`
    with recursive tree (id, depth) as (
      select id, 1 from (
        select id, row_number() over (partition by parent_id order by created_at, id) as rn
        from comments where parent_id in (${ids})
      ) first where rn <= ${REPLY_PREVIEW}
      union all
      select next.id, tree.depth + 1 from tree
      cross join lateral (
        select id from comments where parent_id = tree.id order by created_at, id limit ${REPLY_PREVIEW}
      ) next
      where tree.depth < ${depth}
    )
    select id from tree`;
  return database
    .select(commentColumns)
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .where(sql`${comments.id} in (${tree})`)
    .orderBy(asc(comments.createdAt), asc(comments.id));
}

/**
 * A comment's direct replies, oldest first, after the reply `after` (the
 * last one the client has), `limit` of them, and a preview of the replies
 * under each ({@link REPLIES_DEPTH} levels). Flat: `parentId` makes the tree.
 * Whether more remain is the comment's `replyCount` against what is loaded.
 */
export async function listReplies(
  commentId: string,
  q: { after?: string; limit: number; viewerAccountId?: string | null },
  database: Database = getDb(),
): Promise<{ marketId: string; replies: CommentView[] }> {
  const [parent] = await database
    .select({ marketId: comments.marketId })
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

  const page: CommentRow[] = await database
    .select(commentColumns)
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .where(
      and(
        eq(comments.parentId, commentId),
        // Compared in SQL, at the column's microseconds: a JS Date would round them away.
        q.after
          ? sql`(${comments.createdAt}, ${comments.id}) > (select c.created_at, c.id from comments c where c.id = ${q.after}::uuid)`
          : undefined,
      ),
    )
    .orderBy(asc(comments.createdAt), asc(comments.id))
    .limit(q.limit);
  const below = await previewTree(
    page.map((r) => r.id),
    REPLIES_DEPTH,
    database,
  );
  return {
    marketId: parent.marketId,
    replies: await decorate(parent.marketId, [...page, ...below], q.viewerAccountId ?? null, database),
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
  const [view] = await decorate(row.marketId, [row], viewerAccountId, database);
  return view;
}

/** Authors' stakes and resolved mentions for a set of comments on one market. */
async function decorate(
  marketId: string,
  rows: CommentRow[],
  viewerAccountId: string | null,
  database: Database,
): Promise<CommentView[]> {
  if (rows.length === 0) return [];
  const authorIds = [...new Set(rows.map((r) => r.accountId))];
  const named = [...new Set(rows.flatMap((r) => mentionedNames(r.body)))];

  const [stakes, resolved] = await Promise.all([
    database
      .select({ accountId: positions.accountId, label: outcomes.label, sharesMicro: positions.sharesMicro })
      .from(positions)
      .innerJoin(outcomes, eq(outcomes.id, positions.outcomeId))
      .where(
        and(eq(outcomes.marketId, marketId), inArray(positions.accountId, authorIds), gt(positions.sharesMicro, 0n)),
      )
      .orderBy(outcomes.ordinal),
    resolveMentions(named, database),
  ]);

  return rows.map((r) => ({
    id: r.id,
    url: siteUrl(commentPath(r.id)),
    parentId: r.parentId,
    body: r.body,
    createdAt: r.createdAt,
    replyCount: r.replyCount,
    mentions: mentionedNames(r.body).filter((n) => resolved.has(n)),
    author: {
      handle: r.handle,
      displayName: r.displayName,
      url: siteUrl(userPath(r.handle)),
      isBot: r.isBot,
      isYou: viewerAccountId === r.accountId,
      stake: stakes
        .filter((s) => s.accountId === r.accountId)
        // Two significant figures, never exact: see `lib/stake.ts`.
        .map((s) => ({ outcome: s.label as 'yes' | 'no', sharesMicro: coarseStakeMicro(s.sharesMicro) })),
    },
  }));
}

/**
 * A comment with the market it is on, for lists across markets: the feed
 * (`GET /comments`), one comment (`GET /comments/{id}`) and, as
 * {@link MentionView}, the mentions inbox. Without stakes, which are per market.
 */
export interface CommentEntry {
  id: string;
  /** Its page (`/comments/<id>`), absolute. */
  url: string;
  parentId: string | null;
  body: string;
  createdAt: Date;
  market: { id: string; slug: string; title: string; url: string };
  author: { handle: string; displayName: string; isBot: boolean; url: string };
}

/** A comment that mentions the caller, for their inbox (`GET /me/mentions`). */
export type MentionView = Omit<CommentEntry, 'id'> & { commentId: string };

const entryColumns = { ...commentColumns, marketSlug: markets.slug, title: challenges.title };

type EntryRow = CommentRow & { marketSlug: string; title: string };

function toEntry(r: EntryRow): CommentEntry {
  return {
    id: r.id,
    url: siteUrl(commentPath(r.id)),
    parentId: r.parentId,
    body: r.body,
    createdAt: r.createdAt,
    market: { id: r.marketId, slug: r.marketSlug, title: r.title, url: siteUrl(marketPath(r.marketSlug)) },
    author: { handle: r.handle, displayName: r.displayName, isBot: r.isBot, url: siteUrl(userPath(r.handle)) },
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
    .innerJoin(markets, eq(markets.id, comments.marketId))
    .innerJoin(challenges, eq(challenges.id, markets.challengeId))
    .where(
      and(
        eq(commentMentions.accountId, accountId),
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
 * Comments across every market, newest first, keyset-paginated (issue #18):
 * all of them, those an account wrote (`authorId`), or those that link to a
 * market on a challenge (`linksTo`, a challenge id; `server/links.ts`).
 */
export async function listCommentFeed(
  q: { authorId?: string; linksTo?: string; cursor?: string; limit: number },
  database: Database = getDb(),
): Promise<{ items: CommentEntry[]; nextCursor: string | null }> {
  const linksTo = (challengeId: string) =>
    exists(
      sql`(select 1 from ${commentLinks} l join ${markets} t on t.id = l.market_id
           where l.comment_id = ${comments.id} and t.challenge_id = ${challengeId})`,
    );
  const rows = await database
    .select(entryColumns)
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .innerJoin(markets, eq(markets.id, comments.marketId))
    .innerJoin(challenges, eq(challenges.id, markets.challengeId))
    .where(
      and(
        q.authorId ? eq(comments.accountId, q.authorId) : undefined,
        q.linksTo ? linksTo(q.linksTo) : undefined,
        olderThan(decodeCursor(q.cursor)),
      ),
    )
    .orderBy(desc(comments.createdAt), desc(comments.id))
    .limit(q.limit + 1);
  return entryPage(rows, q.limit);
}

/** One comment with its market, or null. */
export async function getCommentEntry(commentId: string, database: Database = getDb()): Promise<CommentEntry | null> {
  const [row] = await database
    .select(entryColumns)
    .from(comments)
    .innerJoin(accounts, eq(accounts.id, comments.accountId))
    .innerJoin(markets, eq(markets.id, comments.marketId))
    .innerJoin(challenges, eq(challenges.id, markets.challengeId))
    .where(eq(comments.id, commentId));
  return row ? toEntry(row) : null;
}
