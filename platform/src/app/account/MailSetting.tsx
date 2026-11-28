'use client';

import { useState } from 'react';
import { Checkbox, Note } from '@/components/ui';

/** Whether an `@` mention in a comment emails you. Saved through `PATCH /api/v1/me`. */
export function MentionMail({ initial }: { initial: boolean }) {
  const [on, setOn] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle(next: boolean) {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/v1/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mentionMailOptIn: next }),
    });
    setBusy(false);
    if (res.ok) setOn(((await res.json()) as { mentionMailOptIn: boolean }).mentionMailOptIn);
    else setError('Could not save.');
  }

  return (
    <div className="mt-3 font-sans text-sm">
      <Checkbox checked={on} disabled={busy} onCheckedChange={(c) => void toggle(c)}>
        Email me when someone mentions @me in a comment
      </Checkbox>
      {error && <Note ok={false}>{error}</Note>}
    </div>
  );
}
