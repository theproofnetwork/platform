/** Shared by the server (`server/comments.ts`) and the editor. */
export const MAX_COMMENT_LENGTH = 2000;

/** Top-level comments per page of the discussion. Read by the server page and the client alike. */
export const COMMENT_PAGE = 20;

/** Replies fetched per "more replies". */
export const REPLY_PAGE = 20;

/**
 * The orders of a market's discussion (issue #18): its top-level comments
 * newest first (the default), oldest first, or those with the most direct
 * replies first. Replies under a comment are always oldest first.
 */
export const COMMENT_SORTS = ['new', 'old', 'replies'] as const;
export type CommentSort = (typeof COMMENT_SORTS)[number];
