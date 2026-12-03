'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Checkbox, Note } from '@/components/ui';

type SettingField = 'mentionMailOptIn' | 'marketMailOptIn' | 'proLayout' | 'showInstitution';

/** One of the account's settings, as a checkbox. Saved through `PATCH /api/v1/me`. */
export function AccountSetting({
  field,
  initial,
  label,
  hint,
}: {
  field: SettingField;
  initial: boolean;
  label: string;
  /** A line under the checkbox, saying what it changes. */
  hint?: string;
}) {
  const router = useRouter();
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
    if (res.ok) {
      setOn(((await res.json()) as Record<SettingField, boolean>)[field]);
      // The account's head says on hover whether others see its institution (#370).
      if (field === 'showInstitution') router.refresh();
    } else setError('Could not save.');
  }

  return (
    <div className="mt-3 font-sans text-sm">
      <Checkbox checked={on} disabled={busy} onCheckedChange={(c) => void toggle(c)}>
        {label}
      </Checkbox>
      {hint && <p className="mt-1 ml-6 text-[13px] text-muted">{hint}</p>}
      {error && <Note ok={false}>{error}</Note>}
    </div>
  );
}
