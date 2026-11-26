'use client';

import { useState } from 'react';
import { Button } from '@/components/ui';
import { track } from '@/lib/track';

/**
 * ☆ / ★: follow a problem, so the home page lists it under "Following".
 * Through the public API (`PUT`/`DELETE /api/v1/problems/{id}/follow`).
 */
export function FollowButton({ problemId, initial }: { problemId: string; initial: boolean }) {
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
      {following ? '★ following' : '☆ follow'}
    </Button>
  );
}
