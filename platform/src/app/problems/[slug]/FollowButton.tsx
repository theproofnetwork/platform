'use client';

import { Star } from 'lucide-react';
import { useState } from 'react';
import { SignInLink } from '@/components/SignInLink';
import { Button } from '@/components/ui';
import { track } from '@/lib/track';

/**
 * A star (filled while following): follow a problem, so the home page lists it under "Following".
 * Through the public API (`PUT`/`DELETE /api/v1/problems/{id}/follow`). Signed out, the same
 * button links to sign-in, which returns to the problem.
 */
export function FollowButton({
  problemId,
  initial,
  signedIn,
  count,
}: {
  problemId: string;
  initial: boolean;
  signedIn: boolean;
  /** With a count, a framed star and how many follow (a problem's header, issue #77). */
  count?: number;
}) {
  const [following, setFollowing] = useState(initial);
  const [busy, setBusy] = useState(false);
  // Our own follow moves the count at once, until a poll brings a count that has it (#78's review).
  const [own, setOwn] = useState<OwnFollow | null>(null);
  const shown = count === undefined ? undefined : followCountShown(count, own);

  async function toggle() {
    setBusy(true);
    try {
      const res = await fetch(`/api/v1/problems/${problemId}/follow`, { method: following ? 'DELETE' : 'PUT' });
      if (res.ok) {
        const now = ((await res.json()) as { following: boolean }).following;
        if (count !== undefined && now !== following) setOwn((o) => ownFollow(count, o, now));
        setFollowing(now);
        track('follow_toggled', { following: now });
      }
    } finally {
      setBusy(false);
    }
  }

  if (shown !== undefined) {
    const label = signedIn
      ? following
        ? 'Following: click to stop'
        : 'Follow: list it under Following'
      : 'Sign in to follow';
    const inner = (
      <>
        <StarIcon filled={following} />
        <span className="font-mono text-[13px]">{compact(shown)}</span>
      </>
    );
    return signedIn ? (
      <Button
        type="button"
        variant="subtle"
        size="sm"
        onClick={toggle}
        disabled={busy}
        aria-pressed={following}
        title={label}
        aria-label={`${label}; ${shown} following`}
        className="inline-flex items-center"
      >
        {inner}
      </Button>
    ) : (
      <Button asChild variant="subtle" size="sm" className="inline-flex items-center">
        <SignInLink title={label}>{inner}</SignInLink>
      </Button>
    );
  }

  if (!signedIn) {
    return (
      <Button asChild variant="quiet">
        <SignInLink title="Sign in to follow this problem">
          <StarIcon filled={false} />
          follow
        </SignInLink>
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant="quiet"
      onClick={toggle}
      disabled={busy}
      aria-pressed={following}
      title={
        following ? 'Stop listing it under Following on the home page' : 'List it under Following on the home page'
      }
    >
      <StarIcon filled={following} />
      {following ? 'following' : 'follow'}
    </Button>
  );
}

function StarIcon({ filled }: { filled: boolean }) {
  return (
    <Star
      aria-hidden="true"
      strokeWidth={1.75}
      className={`mr-1 inline-block size-3.5 -translate-y-px ${filled ? 'fill-current' : ''}`}
    />
  );
}

/** The viewer's own follows and unfollows since `base` was the count the page had: `delta` is what they add. */
export interface OwnFollow {
  base: number;
  delta: number;
}

/**
 * The follower count to show: the page's `count`, plus the viewer's own change while the page's count is still
 * the one from before it. A poll's count that differs already has it, so it isn't added twice.
 */
export function followCountShown(count: number, own: OwnFollow | null): number {
  return own && own.base === count ? Math.max(0, count + own.delta) : count;
}

/** `own` after the viewer follows (`following`) or stops, with the page's count at `count`. */
export function ownFollow(count: number, own: OwnFollow | null, following: boolean): OwnFollow {
  const delta = own && own.base === count ? own.delta : 0;
  return { base: count, delta: delta + (following ? 1 : -1) };
}

/** 1234 → "1.2k". */
export function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}
