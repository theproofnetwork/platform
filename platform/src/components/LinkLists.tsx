import Link from 'next/link';
import type { CommentEntryJson, MarketJson } from '@/components/market-types';
import { RuledList } from '@/components/ui';
import { ago } from '@/lib/format';
import { commentPath, marketPath } from '@/lib/paths';

/**
 * Short lists of markets and comments that point elsewhere (issue #18): what
 * a challenge links to and is linked from (`app/markets/[slug]/Links.tsx`), and
 * a user's markets and comments (`app/users/[handle]`).
 */

/** Markets by their challenge's title, each with its status. */
export function MarketTitleList({ markets }: { markets: MarketJson[] }) {
  return (
    <RuledList>
      {markets.map((m) => (
        <li key={m.id} className="flex items-baseline justify-between gap-3 py-2">
          <Link href={marketPath(m.slug)} className="min-w-0 truncate hover:underline">
            {m.challenge.title}
          </Link>
          <span className="shrink-0 font-sans text-xs text-muted">
            {m.status === 'resolved' ? `resolved ${m.resolvedOutcome?.toUpperCase() ?? ''}` : m.status}
          </span>
        </li>
      ))}
    </RuledList>
  );
}

/** Comments by the market they are on, each linking to its own page, with who wrote it, when, and its first line. */
export function CommentEntryList({ comments }: { comments: CommentEntryJson[] }) {
  return (
    <RuledList>
      {comments.map((c) => (
        <li key={c.id} className="py-2">
          <Link href={commentPath(c.id)} className="block truncate hover:underline">
            {c.market.title}
          </Link>
          <div className="truncate font-sans text-xs text-muted">
            @{c.author.handle}, <span suppressHydrationWarning>{ago(c.createdAt)} ago</span>: {gist(c.body)}
          </div>
        </li>
      ))}
    </RuledList>
  );
}

/** A comment's first line as plain text, its Markdown links reduced to their text. */
export function gist(body: string): string {
  const line = body.split('\n').find((l) => l.trim() !== '') ?? '';
  return line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
}
