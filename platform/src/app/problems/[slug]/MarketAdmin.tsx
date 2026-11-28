'use client';

import { useState } from 'react';
import type { MarketJson } from '@/components/market-types';
import { Button, ConfirmDialog, Field, Note, Textarea } from '@/components/ui';

/** As the API takes it (`S.MarketActionRequest`). */
const MAX_REASON = 1000;

/**
 * An admin's controls on a market (issue #16): pause or resume it, or void
 * it, each with a reason, which the market then shows. Through
 * `POST /markets/{id}/pause`, `/resume` and `/void`; shown to admins only,
 * and the API checks again. Voiding asks first: it can't be undone.
 */
export function MarketAdmin({ market, onDone }: { market: MarketJson; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (market.status === 'resolved' || market.status === 'voided') return null;

  async function send(action: 'pause' | 'resume' | 'void') {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/markets/${market.id}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        throw new Error(body?.error?.message ?? `request failed (${res.status})`);
      }
      setReason('');
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const missing = !reason.trim();
  return (
    <section aria-label="Admin" className="mt-6 border border-rule p-3 font-sans text-sm">
      <Field label={`Reason (public: the market shows it) · ${market.label}`} className="mt-0">
        <Textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={MAX_REASON}
          className="mt-1 w-full"
        />
      </Field>
      <div className="mt-2 flex flex-wrap justify-end gap-2">
        {market.pause ? (
          <Button size="md" variant="ghost" disabled={busy || missing} onClick={() => void send('resume')}>
            Resume
          </Button>
        ) : (
          <Button size="md" variant="ghost" disabled={busy || missing} onClick={() => void send('pause')}>
            Pause
          </Button>
        )}
        <ConfirmDialog
          title={`Void ${market.question}?`}
          description="It ends for good without an outcome. Each trader gets back what they paid in net, its creator the rest of the collateral, and submissions held for it end without a run. This can’t be undone."
          confirm="Void market"
          onConfirm={() => void send('void')}
        >
          <Button size="md" className="bg-down" disabled={busy || missing}>
            Void
          </Button>
        </ConfirmDialog>
      </div>
      {error && (
        <Note ok={false} className="mt-2">
          {error}
        </Note>
      )}
    </section>
  );
}
