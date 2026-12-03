/** Shared by the server (`server/comments.ts`) and the editor. */
export const MAX_COMMENT_LENGTH = 2000;

/** How long an admin's reason for removing a comment may be (#314). Shared by the API and its button. */
export const COMMENT_REMOVAL_REASON_MAX = 1000;

/** Top-level comments per page of the discussion. Read by the server page and the client alike. */
export const COMMENT_PAGE = 20;

/** Replies fetched per "more replies". */
export const REPLY_PAGE = 20;

/**
 * The orders of a market's discussion (issue #18): its top-level comments
 * newest first (the default), oldest first, or those with the most direct
 * replies first. Replies under a comment are always oldest first.
 */
export const COMMENT_SORTS = ['new', 'old', 'replies', 'relevant'] as const;

/**
 * "Relevant" (issue #77): reactions and replies, decaying with age, as
 * Hacker News ranks stories: `(1 + reactions + 2·replies) / (hours + 2)^1.5`.
 * A reply counts twice a reaction, as it took more to write.
 */
export const RELEVANCE_GRAVITY = 1.5;

/** The longest search of a discussion. */
export const COMMENT_SEARCH_MAX = 200;
export type CommentSort = (typeof COMMENT_SORTS)[number];
