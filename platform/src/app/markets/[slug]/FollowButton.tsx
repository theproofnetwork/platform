'use client';

import { useState } from 'react';
import { Button } from '@/components/ui';

/**
 * ☆ / ★: follow a market, so the home page lists it under "Following".
 * Through the public API (`PUT`/`DELETE /api/v1/markets/{id}/follow`).
 */
export function FollowButton({ marketId, initial }: { marketId: string; initial: boolean }) {
  const [following, setFollowing] = useState(initial);
  const [busy, setBusy] = useState(false);

  async function toggle() {
    setBusy(true);
    try {
      const res = await fetch(`/api/v1/markets/${marketId}/follow`, { method: following ? 'DELETE' : 'PUT' });
      if (res.ok) setFollowing(((await res.json()) as { following: boolean }).following);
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
      className="font-sans"
    >
      {following ? '★ following' : '☆ follow'}
    </Button>
  );
}
