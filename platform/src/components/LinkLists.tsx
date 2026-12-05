import { AccountTick } from '@/components/AccountHandle';
import Link from 'next/link';
import type { CommentEntryJson, MarketJson } from '@/components/market-types';
import { gist } from '@/lib/markdown-tree';
import { RuledList } from '@/components/ui';
import { ago } from '@/lib/format';
import { scoreText } from '@/lib/comment-votes';
import { commentPath, problemPath } from '@/lib/paths';
import { TitleText } from '@/components/TitleText';

/**
 * Short lists of problems and comments that point elsewhere (issue #18): what
 * a problem links to and is linked from (`app/problems/[slug]/Links.tsx`).
 */

/** Problems by their title, each shown by one of its markets (a grouped list), with that market's status. */
export function MarketTitleList({ markets }: { markets: MarketJson[] }) {
  return (
    <RuledList>
      {markets.map((m) => (
        <li key={m.id} className="flex items-baseline justify-between gap-3 py-2">
          <Link href={problemPath(m.problem)} className="min-w-0 truncate hover:underline">
            <TitleText title={m.problem.title} />
          </Link>
          <span className="shrink-0 font-sans text-xs text-muted">
            {m.status === 'resolved' ? `resolved ${m.resolvedOutcome?.toUpperCase() ?? ''}` : m.status}
          </span>
        </li>
      ))}
    </RuledList>
  );
}

/** Comments by the problem they are on, each linking to its own page, with who wrote it, when, and its first line. */
export function CommentEntryList({ comments }: { comments: CommentEntryJson[] }) {
  return (
    <RuledList>
      {comments.map((c) => (
        <li key={c.id} className="py-2">
          <Link href={commentPath(c.id)} className="block truncate hover:underline">
            <TitleText title={c.problem.title} />
          </Link>
          <div className="truncate font-sans text-xs text-muted">
            <CommentEntryDetails comment={c} />
          </div>
        </li>
      ))}
    </RuledList>
  );
}

export function CommentEntryDetails({ comment }: { comment: CommentEntryJson }) {
  return (
    <>
      @{comment.author.handle}
      <AccountTick official={comment.author.official} className="ml-0.5" />,{' '}
      <span suppressHydrationWarning>{ago(comment.createdAt)} ago</span>
      {/* The score, once anyone has voted (#365). */}
      {comment.score !== 0 && <span title="Score: up votes minus down votes"> ({scoreText(comment.score)})</span>}:{' '}
      {gist(comment.body)}
    </>
  );
}
