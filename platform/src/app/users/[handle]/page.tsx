import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { CommentEntryList, MarketTitleList } from '@/components/LinkLists';
import { handleOfSegment } from '@/lib/paths';
import type { CommentEntryJson, MarketJson } from '@/components/market-types';
import { Badge, EmptyState, SectionHeading } from '@/components/ui';
import { day } from '@/lib/format';
import { toWire } from '@/server/api/http';
import { listCommentFeed } from '@/server/comments';
import { findUser } from '@/server/users';
import { listMarkets } from '@/server/views';

export const dynamic = 'force-dynamic';

/** At most this many markets and comments; the rest are in the API. */
const SHOWN = 20;

type Params = { params: Promise<{ handle: string }> };

async function find(params: Params['params']) {
  const handle = handleOfSegment((await params).handle);
  return handle ? findUser(handle) : null;
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const user = await find(params);
  return user ? { title: `${user.displayName} (@${user.handle}) · proofexchange` } : {};
}

/**
 * A public profile (issue #18): who they are, the questions they opened
 * markets on, and their latest comments. Nothing private: no balance,
 * positions, trades or institution (F-001). `GET /api/v1/users/{handle}`,
 * `/markets?creator=` and `/comments?author=` give the same.
 */
export default async function UserPage({ params }: Params) {
  const user = await find(params);
  if (!user) notFound();
  const [created, comments] = await Promise.all([
    listMarkets({ createdBy: user.id, status: 'all', grouped: true, limit: SHOWN, summary: true }),
    listCommentFeed({ authorId: user.id, limit: SHOWN }),
  ]);
  return (
    <main className="mx-auto max-w-[640px]">
      <h1 className="mt-2 text-center text-[30px] leading-tight font-normal">
        <bdi>{user.displayName}</bdi>
      </h1>
      <p className="mt-1 text-center font-sans text-[13px] text-muted">
        <span className="font-mono">@{user.handle}</span>
        {user.isBot && (
          <>
            {' '}
            <Badge>bot</Badge>
          </>
        )}{' '}
        · joined {day(user.createdAt)}
      </p>

      <section aria-labelledby="markets" className="mt-8">
        <SectionHeading as="h2" id="markets" className="mb-2">
          Markets opened
        </SectionHeading>
        {created.items.length > 0 ? (
          <MarketTitleList markets={toWire(created.items) as MarketJson[]} />
        ) : (
          <EmptyState>None yet.</EmptyState>
        )}
      </section>

      <section aria-labelledby="comments" className="mt-8">
        <SectionHeading as="h2" id="comments" className="mb-2">
          Comments
        </SectionHeading>
        {comments.items.length > 0 ? (
          <CommentEntryList comments={toWire(comments.items) as CommentEntryJson[]} />
        ) : (
          <EmptyState>None yet.</EmptyState>
        )}
      </section>
    </main>
  );
}
