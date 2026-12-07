import Link from 'next/link';
import type { ReactNode } from 'react';
import { AccountTick } from '@/components/AccountHandle';
import { Badge } from '@/components/ui';
import { day } from '@/lib/format';
import { institutionBoardPath } from '@/lib/nav';
import { TEAM_INSTITUTION } from '@/lib/ranking';
import type { ProfileView } from '@/server/views';
import { ProfileLinks } from './ProfileLinks';

/**
 * The profile page in three groups (#389): who the person is (this), what they did (their markets, then their
 * comments), and the rest folded (`ProfileFold`). Who: the name, a line with the handle, the institution (only when
 * the person shows it, #370), when they joined and, once there is one, how many proofs they submitted; then their
 * links (#371). That count is the submissions the viewer may see (#144), and nothing else is counted: never how many
 * trades or markets (#78), and no comment count, as the comments' heading has it. What they traded each day is in
 * the activity calendar below (#223), as volume.
 */
export function ProfileWho({ profile }: { profile: ProfileView }) {
  const proofs = profile.submissionCount;
  return (
    <header className="mt-2 text-center">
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
        @{profile.handle} · joined {day(profile.createdAt)}
        {proofs > 0 && ` · ${proofs.toLocaleString('en')} proof${proofs === 1 ? '' : 's'} submitted`}
      </div>
      {profile.institution && (
        <div className="mt-1 font-sans text-[13px] text-muted" data-profile-institution>
          {/* The team's own name has no board to open (`views.rankedInstitutions` leaves it out). */}
          {profile.institution === TEAM_INSTITUTION ? (
            profile.institution
          ) : (
            <Link href={institutionBoardPath(profile.institution)} className="hover:underline">
              {profile.institution}
            </Link>
          )}
        </div>
      )}
      <ProfileLinks links={profile.links} />
    </header>
  );
}

/**
 * The rest of a profile, folded (#389): a native `<details>`, so it opens without script and a person who never
 * opens it is not shown what they have no use for on a first look. `what` names what is inside, in words and never
 * counts, so the closed line says what opening it gets.
 */
export function ProfileFold({ what, children }: { what: string; children: ReactNode }) {
  return (
    <details className="mt-10 border-t border-rule pt-3" data-profile-more>
      <summary className="cursor-pointer font-sans text-[13px] text-muted hover:text-ink">
        More <span className="text-faint">· {what}</span>
      </summary>
      <div className="mt-4 flex flex-col gap-6 [&>*]:mt-0">{children}</div>
    </details>
  );
}
