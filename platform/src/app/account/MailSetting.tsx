'use client';

import { useState } from 'react';
import { Checkbox, Note } from '@/components/ui';

type MailField = 'mentionMailOptIn' | 'marketMailOptIn';

/** One of the account's mail settings, as a checkbox. Saved through `PATCH /api/v1/me`. */
export function MailSetting({ field, initial, label }: { field: MailField; initial: boolean; label: string }) {
  const [on, setOn] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle(next: boolean) {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/v1/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ [field]: next }),
    });
    setBusy(false);
    if (res.ok) setOn(((await res.json()) as Record<MailField, boolean>)[field]);
    else setError('Could not save.');
  }

  return (
    <div className="mt-3 font-sans text-sm">
      <Checkbox checked={on} disabled={busy} onCheckedChange={(c) => void toggle(c)}>
        {label}
      </Checkbox>
      {error && <Note ok={false}>{error}</Note>}
    </div>
  );
}
