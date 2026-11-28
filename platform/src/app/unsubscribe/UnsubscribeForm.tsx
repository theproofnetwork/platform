'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Button, Note } from '@/components/ui';

/** The one button that turns off mail about markets you hold or follow, with the token from the link. */
export function UnsubscribeForm({ token }: { token: string | null }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(token ? null : 'This link has no token. Use the link in the mail.');

  async function unsubscribe() {
    if (!token) return;
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/v1/mail/unsubscribe?token=${encodeURIComponent(token)}`, { method: 'POST' });
    setBusy(false);
    if (res.ok) return setDone(true);
    setError(res.status === 400 ? 'This link is not valid.' : 'Could not unsubscribe. Try again later.');
  }

  if (done) {
    return (
      <p className="mt-3">
        Done: you get no more mail about markets you hold or follow. You can turn it back on on your{' '}
        <Link href="/account">account page</Link>.
      </p>
    );
  }
  return (
    <>
      <p className="mt-3 mb-4">
        Stop the mail about proofs submitted on, and markets resolving of, problems you hold shares in or follow?
        Sign-in mails and mentions are not affected.
      </p>
      <Button type="button" disabled={busy || !token} onClick={() => void unsubscribe()}>
        Stop these emails
      </Button>
      {error && (
        <Note ok={false} className="mt-3">
          {error}
        </Note>
      )}
    </>
  );
}
