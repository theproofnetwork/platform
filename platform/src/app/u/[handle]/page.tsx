import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { Suspense } from 'react';
import { BlockSkeleton, LinesSkeleton } from '@/components/Skeleton';
import { AccountTick } from '@/components/AccountHandle';
import { Markdown } from '@/components/Markdown';
import { Badge, Button, RuledList, SectionHeading } from '@/components/ui';
import { ago, day } from '@/lib/format';
import { problemPath } from '@/lib/links';
import { viewerFromHeaders } from '@/server/auth';
import { sendableMicro } from '@/server/transfers';
import { TRANSFERS_ENABLED } from '@/lib/transfer-limits';
import { BAN_REASON_MAX, findBan } from '@/server/bans';
import { listAccountComments } from '@/server/comments';
import { formerHolderOf } from '@/server/handles';
import { userPath } from '@/lib/paths';
import { findProfile, profilePositions, readerOf } from '@/server/views';
import { BanControl } from './BanControl';
import { ProfilePositions } from './Positions';
import { SendMoney } from '@/components/SendMoney';
import { TitleText } from '@/components/TitleText';

export const dynamic = 'force-dynamic';

/** Comments per page. */
const PAGE = 20;

type Props = {
  params: Promise<{ handle: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/** The profile as the viewer may see it: its submission count, and whether it exists, depend on that (issue #144). */
async function find(params: Props['params']) {
  const viewer = await viewerFromHeaders(await headers());
  return { viewer, profile: await findProfile(decodeURIComponent((await params).handle), readerOf(viewer)) };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { profile } = await find(params);
  if (!profile) return {};
  // A deleted account (#360) is not something to find through a search engine.
  return {
    title: `${profile.displayName} (@${profile.handle}) · qedmarket`,
    ...(profile.deleted && { robots: { index: false } }),
  };
}

/**
 * Someone's public profile: who they are, whether an agent, their exact
 * positions grouped by problem with the resolved ones apart (issue #47), and
 * what they have written, newest first. What `GET /api/v1/accounts/{handle}`,
 * its `/positions` and its `/comments` return; never a balance. A signed-in
 * viewer can send them money from here (`POST /api/v1/me/transfers`, issue #70), unless transfers are paused (#285). Comments are
 * paged with plain links, so it works without JavaScript.
 */
export default async function ProfilePage({ params, searchParams }: Props) {
  const { viewer, profile } = await find(params);
  if (!profile) {
    // A handle its person has changed (#360) leads to their current one, whatever page of comments was asked for.
    // Temporary (307, `redirect`'s default), never `permanentRedirect`: they can change the handle again, and once
    // the 90 days they hold the old one are over somebody else can take it, so a browser or a search engine must
    // not remember "old becomes new" for good. Nothing has streamed yet, so this is a real redirect, not a refresh tag.
    const former = await formerHolderOf(decodeURIComponent((await params).handle));
    if (former) {
      const cursor = (await searchParams).cursor;
      const first = Array.isArray(cursor) ? cursor[0] : cursor;
      redirect(`${userPath(former.handle)}${first ? `?cursor=${encodeURIComponent(first)}` : ''}`);
    }
    notFound();
  }
  const raw = (await searchParams).cursor;
  const cursor = (Array.isArray(raw) ? raw[0] : raw) || undefined;
  const base = `/u/${encodeURIComponent(profile.handle)}`;
  const other = viewer !== null && viewer.account.id !== profile.id;
  // A deleted account (#360) can be neither sent money nor banned: nobody is there to receive or to be told.
  const live = !profile.deleted;

  // Who it is shows once the profile is found, which decides a 404; the rest streams in, each part when read (#289).

  return (
    <main>
      <div className="mt-2 text-center">
        <h1 className="mb-1 inline-flex items-baseline gap-2 text-[30px] leading-tight font-normal max-sm:text-2xl">
          {profile.isBot && <Badge className="self-center">agent</Badge>}
          {profile.displayName}
          <AccountTick official={profile.official} />
          {profile.banned && (
            <Badge tone="down" className="self-center">
              banned
            </Badge>
          )}
        </h1>
        {profile.deleted && (
          <p className="mx-auto mb-2 max-w-md text-[15px] text-muted">
            This account was deleted. What it published stays, without a name.
          </p>
        )}
        <div className="font-mono text-[13px] text-muted">
          @{profile.handle} · joined {day(profile.createdAt)} · {count(profile.commentCount, 'comment')} ·{' '}
          {count(profile.submissionCount, 'proof')} submitted
        </div>
      </div>

      {/* A signed-in trader can send this one money (issue #70); never themselves, and not while transfers are
          paused (issue #285). */}
      {!cursor && other && live && TRANSFERS_ENABLED && (
        <Suspense fallback={<BlockSkeleton className="mx-auto mt-6 h-10 max-w-sm" />}>
          <Send viewer={viewer} handle={profile.handle} />
        </Suspense>
      )}
      {/* Admins only, and never on their own profile: they can't ban themselves (issue #80). */}
      {other && live && viewer.isAdmin && (
        <Suspense fallback={null}>
          <Ban handle={profile.handle} />
        </Suspense>
      )}

      {/* On the first page of comments only: the later pages are for reading back. */}
      {!cursor && (
        <Suspense fallback={<BlockSkeleton className="mt-10 h-40 w-full" />}>
          <Positions id={profile.id} />
        </Suspense>
      )}

      <section className="mt-10">
        <SectionHeading className="mb-2">Comments</SectionHeading>
        <Suspense key={cursor ?? ''} fallback={<LinesSkeleton lines={6} className="mt-3" />}>
          <Comments id={profile.id} cursor={cursor} base={base} />
        </Suspense>
      </section>
    </main>
  );
}

type FoundViewer = NonNullable<Awaited<ReturnType<typeof find>>['viewer']>;

async function Send({ viewer, handle }: { viewer: FoundViewer; handle: string }) {
  // What the viewer may send: only earned money (issue #70, decided on #97).
  const sendable = await sendableMicro(viewer.account);
  return <SendMoney to={handle} sendableMicro={sendable.toString()} className="mx-auto mt-6 max-w-sm" />;
}

async function Ban({ handle }: { handle: string }) {
  const ban = await findBan(handle);
  return (
    ban && <BanControl ban={{ ...ban, bannedAt: ban.bannedAt?.toISOString() ?? null }} maxReason={BAN_REASON_MAX} />
  );
}

async function Positions({ id }: { id: string }) {
  const held = await profilePositions(id);
  return <ProfilePositions open={held.open} resolved={held.resolved} />;
}

async function Comments({ id, cursor, base }: { id: string; cursor: string | undefined; base: string }) {
  const page = await listAccountComments(id, { cursor, limit: PAGE });
  return (
    <>
      {page.items.length === 0 ? (
        <div className="py-6 text-muted italic">No comments yet.</div>
      ) : (
        <RuledList>
          {page.items.map((c) => (
            <li key={c.commentId} className="py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 font-sans text-[13px] text-muted">
                <span>
                  {c.parentId ? 'replied on ' : 'on '}
                  <Link href={problemPath(c.problem)} className="text-ink hover:underline">
                    <TitleText title={c.problem.title} />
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
    </>
  );
}

function count(n: number, noun: string): string {
  return `${n.toLocaleString('en')} ${noun}${n === 1 ? '' : 's'}`;
}
