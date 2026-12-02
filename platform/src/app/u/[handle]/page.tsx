import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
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
import { findProfile, profilePositions, readerOf } from '@/server/views';
import { BanControl } from './BanControl';
import { ProfilePositions } from './Positions';
import { SendMoney } from '@/components/SendMoney';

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
  return profile ? { title: `${profile.displayName} (@${profile.handle}) · qedmarket` } : {};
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
  if (!profile) notFound();
  const raw = (await searchParams).cursor;
  const cursor = (Array.isArray(raw) ? raw[0] : raw) || undefined;
  const [page, held] = await Promise.all([
    listAccountComments(profile.id, { cursor, limit: PAGE }),
    profilePositions(profile.id),
  ]);
  // What the viewer may send: only earned money (issue #70, decided on #97).
  // None while transfers are paused (issue #285): no form, so no send from here.
  const sendable =
    TRANSFERS_ENABLED && viewer && viewer.account.id !== profile.id ? await sendableMicro(viewer.account) : null;
  // Admins only, and never on their own profile: they can't ban themselves (issue #80).
  const ban = viewer?.isAdmin && viewer.account.id !== profile.id ? await findBan(profile.handle) : null;
  const base = `/u/${encodeURIComponent(profile.handle)}`;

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
        <div className="font-mono text-[13px] text-muted">
          @{profile.handle} · joined {day(profile.createdAt)} · {count(profile.commentCount, 'comment')} ·{' '}
          {count(profile.submissionCount, 'proof')} submitted
        </div>
      </div>

      {/* A signed-in trader can send this one money (issue #70); never themselves. */}
      {!cursor && sendable !== null && (
        <SendMoney to={profile.handle} sendableMicro={sendable.toString()} className="mx-auto mt-6 max-w-sm" />
      )}
      {ban && <BanControl ban={{ ...ban, bannedAt: ban.bannedAt?.toISOString() ?? null }} maxReason={BAN_REASON_MAX} />}

      {/* On the first page of comments only: the later pages are for reading back. */}
      {!cursor && <ProfilePositions open={held.open} resolved={held.resolved} />}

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
                    <Link href={problemPath(c.problem)} className="text-ink hover:underline">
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
