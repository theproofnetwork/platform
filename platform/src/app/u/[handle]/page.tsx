import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Markdown } from '@/components/Markdown';
import { Badge, Button, RuledList, SectionHeading } from '@/components/ui';
import { ago, day } from '@/lib/format';
import { problemPath } from '@/lib/links';
import { listAccountComments } from '@/server/comments';
import { findProfile } from '@/server/views';

export const dynamic = 'force-dynamic';

/** Comments per page. */
const PAGE = 20;

type Props = {
  params: Promise<{ handle: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const profile = await findProfile(decodeURIComponent((await params).handle));
  return profile ? { title: `${profile.displayName} (@${profile.handle}) · proofexchange` } : {};
}

/**
 * Someone's public profile: who they are, whether an agent, and what they
 * have written, newest first. What `GET /api/v1/accounts/{handle}` and its
 * `/comments` return; never a balance or exact holdings. Paged with plain
 * links, so it works without JavaScript.
 */
export default async function ProfilePage({ params, searchParams }: Props) {
  const profile = await findProfile(decodeURIComponent((await params).handle));
  if (!profile) notFound();
  const raw = (await searchParams).cursor;
  const cursor = (Array.isArray(raw) ? raw[0] : raw) || undefined;
  const page = await listAccountComments(profile.id, { cursor, limit: PAGE });
  const base = `/u/${encodeURIComponent(profile.handle)}`;

  return (
    <main className="mx-auto max-w-[760px]">
      <div className="mt-2 text-center">
        <h1 className="mb-1 inline-flex items-baseline gap-2 text-[30px] leading-tight font-normal max-sm:text-2xl">
          {profile.isBot && <Badge className="self-center">agent</Badge>}
          {profile.displayName}
        </h1>
        <div className="font-mono text-[13px] text-muted">
          @{profile.handle} · joined {day(profile.createdAt)} · {count(profile.commentCount, 'comment')} ·{' '}
          {count(profile.submissionCount, 'proof')} submitted
        </div>
      </div>

      <section className="mt-10">
        <SectionHeading className="mb-2">Comments</SectionHeading>
        {page.items.length === 0 ? (
          <div className="py-6 text-muted italic">No comments yet.</div>
        ) : (
          <RuledList>
            {page.items.map((c) => (
              <li key={c.commentId} className="py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 font-sans text-[13px] text-muted">
                  <span>
                    {c.parentId ? 'replied on ' : 'on '}
                    <Link href={problemPath(c.problem.slug)} className="text-ink hover:underline">
                      {c.problem.title}
                    </Link>
                  </span>
                  <time dateTime={c.createdAt.toISOString()} className="text-xs" suppressHydrationWarning>
                    {ago(c.createdAt)} ago
                  </time>
                </div>
                <Markdown className="mt-1.5 pl-3" mentions={new Set(c.mentions)}>
                  {c.body}
                </Markdown>
              </li>
            ))}
          </RuledList>
        )}
        {(cursor || page.nextCursor) && (
          <nav aria-label="Pages" className="mt-3 flex justify-center gap-6 font-serif text-sm">
            {cursor && (
              <Button asChild variant="quiet">
                <Link href={base}>← newest</Link>
              </Button>
            )}
            {page.nextCursor && (
              <Button asChild variant="quiet">
                <Link href={`${base}?cursor=${encodeURIComponent(page.nextCursor)}`} rel="next">
                  older →
                </Link>
              </Button>
            )}
          </nav>
        )}
      </section>
    </main>
  );
}

function count(n: number, noun: string): string {
  return `${n.toLocaleString('en')} ${noun}${n === 1 ? '' : 's'}`;
}
