'use client';

import { ArrowBigDown, ArrowBigUp } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import { cn } from '@/components/ui';
import { type CommentVote, scoreText, toggleVote, voteScore } from '@/lib/comment-votes';
import { authHref } from '@/lib/return-to';
import { track } from '@/lib/track';

/** The wire form of `S.CommentVote`: the comment's score and the viewer's vote, as they now are. */
export interface VoteJson {
  score: number;
  myVote: CommentVote;
}

/**
 * A comment's up and down arrows with its score between them (#365), as on Reddit: one vote per person, which
 * the same arrow again takes back and the other arrow changes. Only the score shows, never how many voted each way.
 *
 * A click shows its effect at once and is then settled by what the server answers; both are shown only until the next
 * poll brings the comment again, which is the truth (as `Reactions` does). The author's own comment can't be voted on
 * (the API refuses), so its arrows are off; signed out, an arrow takes you to sign in and back here.
 */
export function Votes({
  commentId,
  score,
  myVote,
  canVote,
  own,
}: {
  commentId: string;
  score: number;
  myVote: CommentVote;
  /** Signed in. Signed out, an arrow takes them to sign in (or up), and back here. */
  canVote: boolean;
  /** The viewer wrote the comment: no voting on your own. */
  own: boolean;
}) {
  // Our last change, valid while the polled comment is the one it was made on.
  const polled = `${score}:${myVote}`;
  const [local, setLocal] = useState<{ base: string; vote: VoteJson } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const shown = local && local.base === polled ? local.vote : { score, myVote };

  const router = useRouter();
  const here = usePathname();

  async function cast(direction: 1 | -1) {
    if (!canVote) return router.push(authHref('/sign-in', here));
    if (busy || own) return;
    const value = toggleVote(shown.myVote, direction);
    const before = shown;
    setBusy(true);
    setProblem(null);
    setLocal({ base: polled, vote: { score: voteScore(before.score, before.myVote, value), myVote: value } });
    const res = await fetch(`/api/v1/comments/${commentId}/vote`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value }),
    }).catch(() => null);
    setBusy(false);
    if (res?.ok) {
      track('comment_voted', { target: value === 1 ? 'up' : value === -1 ? 'down' : 'off' });
      setLocal({ base: polled, vote: (await res.json()) as VoteJson });
    } else {
      setLocal(null);
      setProblem(res?.status === 429 ? 'Too many requests. Wait a moment.' : 'Could not vote.');
    }
  }

  const arrow = (direction: 1 | -1) => {
    const mine = shown.myVote === direction;
    const label = direction === 1 ? 'Up vote' : 'Down vote';
    const Icon = direction === 1 ? ArrowBigUp : ArrowBigDown;
    return (
      <button
        type="button"
        onClick={() => void cast(direction)}
        aria-pressed={mine}
        aria-disabled={own || undefined}
        aria-label={mine ? `${label}, yours: take it back` : label}
        title={own ? 'You can’t vote on your own comment' : mine ? `${label}: click to take it back` : label}
        className={cn(
          'inline-flex size-5 items-center justify-center rounded-sm text-faint transition-colors max-sm:size-9',
          own ? 'cursor-not-allowed opacity-40' : 'cursor-pointer hover:bg-highlight hover:text-ink',
          mine && (direction === 1 ? 'text-up' : 'text-down'),
        )}
      >
        <Icon aria-hidden="true" strokeWidth={1.75} className="size-4" fill={mine ? 'currentColor' : 'none'} />
      </button>
    );
  };

  return (
    <span className="inline-flex items-center" role="group" aria-label="Votes">
      {arrow(1)}
      <span
        className="min-w-[2ch] px-0.5 text-center font-mono text-xs text-ink tabular-nums"
        aria-label={`Score ${shown.score}`}
        title="Up votes minus down votes"
      >
        {scoreText(shown.score)}
      </span>
      {arrow(-1)}
      {problem && (
        <span role="alert" className="ml-1.5 text-down">
          {problem}
        </span>
      )}
    </span>
  );
}
