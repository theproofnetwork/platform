/**
 * Up and down votes on comments (#365), shared by the server (`server/comments.ts`) and the discussion's UI.
 * Nothing here knows the database.
 */

/** A vote: up, down, or `0`, which takes yours back. */
export const COMMENT_VOTES = [1, -1, 0] as const;
export type CommentVote = (typeof COMMENT_VOTES)[number];

/**
 * A comment whose score is below this starts folded, with a "show" button (#365). The score is the up votes
 * minus the down votes: -5 is still shown, -6 is folded. One account is one vote, so it takes six accounts.
 */
export const FOLD_BELOW = -5;

/**
 * Whether a comment starts folded: its score is very low. Only the page's first view of it: a person's own
 * fold or unfold stays as they left it, and a score that moves later never folds or unfolds a comment on its own.
 * A removed comment has nothing to hide (it is already a stub) and starts open.
 */
export function startsFolded(score: number, removed = false): boolean {
  return !removed && score < FOLD_BELOW;
}

/**
 * The score as the page writes it: a plain integer, with a real minus sign (U+2212) so it lines up with the digits,
 * and never "-0".
 */
export function scoreText(score: number): string {
  return score < 0 ? `−${Math.abs(score)}` : String(score);
}

/**
 * What changing a vote from `before` to `after` does to the comment's score: the difference. Voting up on a
 * comment you had voted down on is +2; taking back a down vote is +1.
 */
export function scoreChange(before: CommentVote, after: CommentVote): number {
  return after - before;
}

/** The score after changing a vote from `before` to `after`: what the arrows show before the server has answered. */
export function voteScore(score: number, before: CommentVote, after: CommentVote): number {
  return score + scoreChange(before, after);
}

/** The vote a click on an arrow makes: the same arrow again takes your vote back, the other one changes it. */
export function toggleVote(current: CommentVote, clicked: 1 | -1): CommentVote {
  return current === clicked ? 0 : clicked;
}
