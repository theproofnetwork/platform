import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { cache, Suspense } from 'react';
import { BlockSkeleton, LinesSkeleton } from '@/components/Skeleton';
import { Markdown } from '@/components/Markdown';
import { Button, RuledList, SectionHeading } from '@/components/ui';
import { ago } from '@/lib/format';
import { problemPath } from '@/lib/links';
import { viewerFromHeaders } from '@/server/auth';
import { sendableMicro } from '@/server/transfers';
import { TRANSFERS_ENABLED } from '@/lib/transfer-limits';
import { BAN_REASON_MAX, findBan } from '@/server/bans';
import { listAccountComments } from '@/server/comments';
import { formerHolderOf } from '@/server/handles';
import { userPath } from '@/lib/paths';
import { findProfile, profilePositions, readerOf, type ProfileView } from '@/server/views';
import { activityOf } from '@/server/trading-days';
import { ActivityCalendar } from './ActivityCalendar';
import { BanControl } from './BanControl';
import { MARKETS_SHOWN, OpenPositions, ResolvedPositions } from './Positions';
import { ProfileFold, ProfileWho } from './ProfileSections';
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

/** Their positions, read once for the Markets section and the fold, which both show some of them (#389). */
const heldBy = cache((id: string) => profilePositions(id));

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
 * Someone's public profile, in three groups (#389): who they are (name, whether an agent, institution, links), what
 * they did (what they traded each day and their trading streak (#223), the markets they hold a position in, exact
 * shares per problem (issue #47), then what they have written,
 * newest first), and the rest folded: more markets, their resolved positions, and for a signed-in viewer sending them money
 * (`POST /api/v1/me/transfers`, issue #70, unless transfers are paused, #285) and for an admin the ban (#80). What
 * `GET /api/v1/accounts/{handle}`, its `/positions`, `/activity` and `/comments` return; never a balance, and never how
 * many trades or markets (#78): the calendar shows volume, coarsened as on the ranking. Comments are paged with plain links, so it works without JavaScript.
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

  // Who it is shows once the profile is found, which decides a 404; the rest streams in, each part when read (#289).

  return (
    <main>
      <ProfileWho profile={profile} />

      {/* On the first page of comments only: the later pages are for reading back. The platform's account and the
          admins don't trade (#335): no calendar for them. */}
      {!cursor && !profile.official && (
        <Suspense fallback={<BlockSkeleton className="mt-10 h-32 w-full" />}>
          <Activity profile={profile} />
        </Suspense>
      )}

      {!cursor && (
        <Suspense fallback={<BlockSkeleton className="mt-10 h-40 w-full" />}>
          <Markets id={profile.id} />
        </Suspense>
      )}

      <section className="mt-10">
        <SectionHeading className="mb-2">
          Comments
          {profile.commentCount > 0 && (
            <span className="ml-2 font-sans text-[13px] text-faint">{profile.commentCount.toLocaleString('en')}</span>
          )}
        </SectionHeading>
        <Suspense key={cursor ?? ''} fallback={<LinesSkeleton lines={6} className="mt-3" />}>
          <Comments id={profile.id} cursor={cursor} base={base} />
        </Suspense>
      </section>

      <Suspense fallback={null}>
        <More viewer={viewer} profile={profile} first={!cursor} />
      </Suspense>
    </main>
  );
}

type FoundViewer = NonNullable<Awaited<ReturnType<typeof find>>['viewer']>;

async function Markets({ id }: { id: string }) {
  return <OpenPositions open={(await heldBy(id)).open.slice(0, MARKETS_SHOWN)} />;
}

/**
 * The folded rest (#389), nothing when there is none: the markets past the first few; their resolved positions; sending them money, to a signed-in
 * trader but never themselves, and not while transfers are paused (issue #285), and only earned money (issue #70,
 * decided on #97); and for an admin, never on their own profile, the ban (issue #80: they can't ban themselves).
 * The later pages of comments have only the ban.
 */
async function More({ viewer, profile, first }: { viewer: FoundViewer | null; profile: ProfileView; first: boolean }) {
  // A deleted account (#360) can be neither sent money nor banned: nobody is there to receive or to be told.
  const other = viewer !== null && viewer.account.id !== profile.id && !profile.deleted ? viewer : null;
  const [held, sendable, ban] = await Promise.all([
    first ? heldBy(profile.id) : null,
    first && other && TRANSFERS_ENABLED ? sendableMicro(other.account) : null,
    other?.isAdmin ? findBan(profile.handle) : null,
  ]);
  const resolved = held?.resolved ?? [];
  const rest = held?.open.slice(MARKETS_SHOWN) ?? [];
  const what = [
    rest.length > 0 && 'more markets',
    resolved.length > 0 && 'resolved markets',
    sendable !== null && 'send money',
    ban && 'admin',
  ].filter(Boolean);
  if (what.length === 0) return null;
  return (
    <ProfileFold what={what.join(', ')}>
      <OpenPositions open={rest} heading="More markets" id="more-markets" />
      {resolved.length > 0 && <ResolvedPositions resolved={resolved} />}
      {sendable !== null && <SendMoney to={profile.handle} sendableMicro={sendable.toString()} className="max-w-sm" />}
      {ban && <BanControl ban={{ ...ban, bannedAt: ban.bannedAt?.toISOString() ?? null }} maxReason={BAN_REASON_MAX} />}
    </ProfileFold>
  );
}

/**
 * The activity calendar (#223): what they traded on each UTC day of the last year, to two significant figures, and the
 * trading streak. What `GET /api/v1/accounts/{handle}/activity` returns, and the streak of the profile.
 */
async function Activity({ profile }: { profile: ProfileView }) {
  const activity = await activityOf(profile.id);
  return (
    // No heading (owner, #223): the calendar and its streak line stand on their own, named for a screen reader.
    <section className="mt-8" aria-label="Trading activity" data-profile-activity>
      <ActivityCalendar
        days={activity.days.map((d) => ({ date: d.date, volumeMicro: d.volumeMicro.toString() }))}
        today={activity.to}
        streak={profile.tradingStreak}
      />
    </section>
  );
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
