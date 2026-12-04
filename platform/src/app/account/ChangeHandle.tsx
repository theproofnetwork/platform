'use client';

import { useState } from 'react';
import { HandleField, useHandleFeedback } from '@/components/HandleField';
import { Button, ConfirmDialog, Note } from '@/components/ui';
import { day } from '@/lib/format';
import { blocksSending } from '@/lib/handle-check';
import { HANDLE_COOLDOWN_DAYS, HANDLE_RESERVED_DAYS, normaliseHandle } from '@/lib/handles';

/**
 * Change the handle (#360), under the account's name: a field that says "free" or "taken" while typing, a question
 * before it is sent (the next change is 30 days away), and `POST /api/v1/me/handle`, which decides. A handle the
 * account cannot change (the platform's, an admin's), or changed less than 30 days ago, shows why instead of a field.
 */
export function ChangeHandle({
  handle,
  allowed,
  availableAt,
  reason,
}: {
  handle: string;
  allowed: boolean;
  /** ISO time the next change is allowed, when it is the 30 days that stop it. */
  availableAt: string | null;
  reason: string | null;
}) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const feedback = useHandleFeedback(typed, handle);
  const wanted = normaliseHandle(typed);

  if (!allowed) {
    return (
      <p className="mt-2 max-w-md text-sm text-muted">
        {availableAt
          ? `You changed your handle recently. You can change it again on ${day(availableAt)}.`
          : `${reason ? reason[0].toUpperCase() + reason.slice(1) : 'Your handle cannot be changed'}.`}
      </p>
    );
  }

  async function change() {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/v1/me/handle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: wanted }),
    }).catch(() => null);
    if (res?.ok) {
      // A full load: the navbar is in the root layout and would go on showing the old handle (as `Finish` does).
      window.location.reload();
      return;
    }
    setBusy(false);
    const failure = res ? (await res.json().catch(() => null))?.error : null;
    setError(
      failure?.code === 'handle_taken'
        ? `@${wanted} was just taken. Please pick another handle.`
        : failure?.code === 'handle_cooldown'
          ? 'You changed your handle recently. Reload to see when you can change it again.'
          : failure?.message
            ? `${failure.message[0].toUpperCase()}${failure.message.slice(1)}.`
            : 'Could not change your handle.',
    );
  }

  return (
    <div className="mt-2 max-w-md font-sans text-sm">
      <p className="mb-2 text-muted">
        People @mention you and link to you by it. You can change it once in {HANDLE_COOLDOWN_DAYS} days.
      </p>
      <HandleField value={typed} onChange={setTyped} feedback={feedback} className="mb-3" />
      <ConfirmDialog
        title={`Change your handle to @${wanted}?`}
        description={`@${handle} is kept for you for ${HANDLE_RESERVED_DAYS} days, and links to it lead to @${wanted}. You cannot change it again for ${HANDLE_COOLDOWN_DAYS} days.`}
        confirm="Change handle"
        onConfirm={() => void change()}
      >
        <Button disabled={busy || !wanted || blocksSending(feedback) || feedback.kind === 'checking'}>
          {busy ? '…' : 'Change handle'}
        </Button>
      </ConfirmDialog>
      {error && <Note ok={false}>{error}</Note>}
    </div>
  );
}
