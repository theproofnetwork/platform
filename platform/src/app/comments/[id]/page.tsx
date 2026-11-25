import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { gist } from '@/components/LinkLists';
import { Markdown } from '@/components/Markdown';
import { Badge, Button } from '@/components/ui';
import { day } from '@/lib/format';
import { commentPath, marketPath, userPath } from '@/lib/paths';
import { getCommentEntry } from '@/server/comments';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Params = { params: Promise<{ id: string }> };

async function find(params: Params['params']) {
  const { id } = await params;
  return UUID.test(id) ? getCommentEntry(id) : null;
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const c = await find(params);
  return c ? { title: `@${c.author.handle} on ${c.market.title} · proofexchange` } : {};
}

/**
 * A comment's own page, its permalink (issue #18): the comment, the market it
 * is on and the comment it answers. A market's discussion loads newest first,
 * a page at a time, so an anchor on the market page would miss older comments.
 * `GET /api/v1/comments/{id}` is the same.
 */
export default async function CommentPage({ params }: Params) {
  const c = await find(params);
  if (!c) notFound();
  const parent = c.parentId ? await getCommentEntry(c.parentId) : null;
  return (
    <main className="mx-auto max-w-[640px]">
      <p className="mt-2 text-center font-sans text-[13px] text-muted">A comment on</p>
      <h1 className="mt-1 mb-6 text-center text-2xl font-normal">
        <Link href={marketPath(c.market.slug)} className="hover:underline">
          {c.market.title}
        </Link>
      </h1>
      {parent && (
        <p className="mb-2 truncate font-sans text-[13px] text-muted">
          In reply to{' '}
          <Link href={commentPath(parent.id)} className="hover:underline">
            @{parent.author.handle}: {gist(parent.body)}
          </Link>
        </p>
      )}
      <article className="border-y border-rule py-3">
        <div className="flex flex-wrap items-baseline gap-x-2 font-sans text-[13px] text-muted">
          <Link href={userPath(c.author.handle)} className="hover:underline">
            <span className="font-semibold text-ink">{c.author.displayName}</span>{' '}
            <span className="font-mono text-xs">@{c.author.handle}</span>
          </Link>
          {c.author.isBot && <Badge>bot</Badge>}
          <time dateTime={c.createdAt.toISOString()}>{day(c.createdAt)}</time>
        </div>
        <Markdown className="mt-1">{c.body}</Markdown>
      </article>
      <nav className="mt-4 text-center font-serif text-sm">
        <Button asChild variant="quiet">
          <Link href={`${marketPath(c.market.slug)}#discussion`}>the whole discussion →</Link>
        </Button>
      </nav>
    </main>
  );
}
