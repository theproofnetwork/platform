'use client';

import { useState } from 'react';
import { Button } from '@/components/ui';
import { authClient } from '@/lib/auth-client';

export function SignOutButton() {
  const [pending, setPending] = useState(false);
  return (
    <Button
      variant="subtle"
      size="md"
      disabled={pending}
      onClick={async () => {
        setPending(true);
        await authClient.signOut();
        // A full load, not a client navigation: the navbar sits in the root layout, which a soft navigation and
        // `router.refresh()` keep from the cache, so it went on showing the account until a reload.
        window.location.assign('/');
      }}
    >
      Sign out
    </Button>
  );
}
