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
}: {
  problemId: string;
  initial: boolean;
  signedIn: boolean;
}) {
  const [following, setFollowing] = useState(initial);
  const [busy, setBusy] = useState(false);

  async function toggle() {
    setBusy(true);
    try {
      const res = await fetch(`/api/v1/problems/${problemId}/follow`, { method: following ? 'DELETE' : 'PUT' });
      if (res.ok) {
        const now = ((await res.json()) as { following: boolean }).following;
        setFollowing(now);
        track('follow_toggled', { following: now });
      }
    } finally {
      setBusy(false);
    }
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
