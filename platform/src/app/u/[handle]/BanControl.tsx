'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, ConfirmDialog, Field, Note, Textarea } from '@/components/ui';
import { day } from '@/lib/format';

/** The wire form of `S.AccountBan`. */
export interface BanJson {
  handle: string;
  banned: boolean;
  bannedAt: string | null;
  bannedBy: string | null;
  reason: string | null;
}

/**
 * An admin's control on a profile (issue #80): ban the account, with a reason
 * for the record, or lift its ban. Through `POST`/`DELETE /accounts/{handle}/ban`,
 * then the page reloads its data. Shown to admins only; the API checks again.
 */
export function BanControl({ ban, maxReason }: { ban: BanJson; maxReason: number }) {
  const router = useRouter();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const path = `/api/v1/accounts/${encodeURIComponent(ban.handle)}/ban`;

  async function send(init: RequestInit) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(path, { ...init, headers: { 'content-type': 'application/json' } });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        throw new Error(body?.error?.message ?? `request failed (${res.status})`);
      }
      setReason('');
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Admin" className="mt-6 border border-rule p-3 font-sans text-sm">
      {ban.banned ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <p className="min-w-0 text-muted">
            Banned{ban.bannedBy ? ` by @${ban.bannedBy}` : ''}
            {ban.bannedAt ? ` on ${day(ban.bannedAt)}` : ''}: <span className="text-ink">{ban.reason}</span>
          </p>
          <ConfirmDialog
            title={`Lift the ban on @${ban.handle}?`}
            description="The account can trade, comment and create markets again."
            confirm="Lift ban"
            onConfirm={() => void send({ method: 'DELETE' })}
          >
            <Button size="md" variant="ghost" disabled={busy}>
              Lift ban
            </Button>
          </ConfirmDialog>
        </div>
      ) : (
        <div>
          <Field label="Reason for a ban (admins see it, nobody else)" className="mt-0">
            <Textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={maxReason}
              className="mt-1 w-full"
            />
          </Field>
          <div className="mt-2 flex justify-end">
            <ConfirmDialog
              title={`Ban @${ban.handle}?`}
              description="It can still read, but no longer trade, comment, submit or create markets, and gets no new API keys. Its balance and positions stay as they are."
              confirm="Ban"
              onConfirm={() => void send({ method: 'POST', body: JSON.stringify({ reason }) })}
            >
              <Button size="md" className="bg-down" disabled={busy || !reason.trim()}>
                Ban account
              </Button>
            </ConfirmDialog>
          </div>
        </div>
      )}
      {error && (
        <Note ok={false} className="mt-2">
          {error}
        </Note>
      )}
    </section>
  );
}
