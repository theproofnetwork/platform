import { RELEVANCE_GRAVITY, type CommentSort } from './comment-limits';

/** What ordering a comment needs: when it was written, its replies and its reactions. */
export interface Ordered {
  id: string;
  createdAt: string;
  replyCount: number;
  reactions: { count: number }[];
}

/**
 * Comments in the order `sort` gives, as `listComments` (`server/comments.ts`) orders a page: newest or oldest
 * first, most replies first, or "relevant": reactions and twice the replies, decaying with age. The discussion
 * orders replies by it too, at every level (#78).
 */
export function byOrder(sort: CommentSort, now = Date.now()): (a: Ordered, b: Ordered) => number {
  const newest = (a: Ordered, b: Ordered) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
  if (sort === 'old') return (a, b) => -newest(a, b);
  if (sort === 'replies') return (a, b) => b.replyCount - a.replyCount || newest(a, b);
  if (sort === 'new') return newest;
  const score = (c: Ordered) =>
    (1 + c.reactions.reduce((n, r) => n + r.count, 0) + 2 * c.replyCount) /
    Math.pow((now - Date.parse(c.createdAt)) / 3_600_000 + 2, RELEVANCE_GRAVITY);
  return (a, b) => score(b) - score(a) || newest(a, b);
}
