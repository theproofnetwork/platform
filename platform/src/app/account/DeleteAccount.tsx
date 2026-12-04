'use client';

import { useState } from 'react';
import { Button, ConfirmDialog, Input, Note } from '@/components/ui';
import { DELETION_GRACE_DAYS } from '@/lib/deleted-accounts';
import { normaliseHandle } from '@/lib/handles';

/**
 * Delete the account (#360), at the end of `/account`: says what is deleted and what is kept, asks for the handle
 * typed (the button waits for it), asks once more, and sends `POST /api/v1/me/delete`. That ends the session, so the
 * person lands on a page that says when it will be deleted and how to keep it. An account that cannot be deleted
 * (the platform's, an admin's) shows why instead.
 */
export function DeleteAccount({ handle, refused }: { handle: string; refused: string | null }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (refused) {
    return <p className="mt-2 max-w-md text-sm text-muted">{refused[0].toUpperCase() + refused.slice(1)}.</p>;
  }

  async function remove() {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/v1/me/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: typed }),
    }).catch(() => null);
    if (res?.ok) {
      const { deletesAt } = (await res.json()) as { deletesAt: string };
      // A full load: the navbar is in the root layout, and the session it showed is gone.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a soft navigation keeps the navbar
      window.location.assign(`/account/deleted?on=${encodeURIComponent(deletesAt)}`);
      return;
    }
    setBusy(false);
    const failure = res ? (await res.json().catch(() => null))?.error : null;
    setError(
      failure?.message
        ? `${failure.message[0].toUpperCase()}${failure.message.slice(1)}.`
        : 'Could not delete your account.',
    );
  }

  return (
    <div className="mt-2 max-w-md font-sans text-sm">
      <p className="mb-2 text-muted">
        Your account is disabled at once and deleted after {DELETION_GRACE_DAYS} days; signing in again before then
        cancels it. Your name, email address and institution are removed. Your cash and positions are not sold or paid
        out: they stay on the account, frozen, and what you wrote and published stays as &ldquo;Deleted user&rdquo;. The
        address cannot be used for a new account.
      </p>
      <label className="mb-1 block text-muted" htmlFor="delete-handle">
        Type your handle, <span className="font-mono">@{handle}</span>, to confirm:
      </label>
      <Input
        id="delete-handle"
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        name="confirm-handle"
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        className="mb-3 font-mono"
      />
      <ConfirmDialog
        title="Delete your account?"
        description={`It is disabled now and deleted after ${DELETION_GRACE_DAYS} days. Your cash and positions stay on it, frozen. Signing in again before then cancels this.`}
        confirm="Delete account"
        onConfirm={() => void remove()}
      >
        <Button variant="subtle" disabled={busy || normaliseHandle(typed) !== handle}>
          {busy ? '…' : 'Delete my account'}
        </Button>
      </ConfirmDialog>
      {error && <Note ok={false}>{error}</Note>}
    </div>
  );
}
