'use client';

import { useEffect, useState } from 'react';
import type { MarketJson } from '@/components/market-types';
import { Button, ConfirmDialog, Field, Note, Textarea } from '@/components/ui';
import { money } from '@/lib/format';

/** As the API takes it (`S.MarketActionRequest`). */
const MAX_REASON = 1000;

/** The wire form of `S.VoidPreview`. */
interface VoidPreviewJson {
  refunds: { handle: string; refundMicro: string }[];
  clawbacks: { handle: string; owedMicro: string; collectedMicro: string; debtMicro: string }[];
  creatorMicro: string;
  shortfallMicro: string;
  payoutMicro: string;
  maxPayoutMicro: string;
  stake: boolean;
}

/**
 * An admin's controls on a market (issue #16): pause or resume it, or void
 * it, each with a reason, which the market then shows. Through
 * `POST /markets/{id}/pause`, `/resume` and `/void`; shown to admins only,
 * and the API checks again. Voiding asks first, with what it would move
 * (`GET /markets/{id}/void/preview`): every account it takes money back
 * from, with the amount, and in red the debt it leaves those who spent their
 * gain; confirming accepts that much debt and no more.
 */
export function MarketAdmin({ market, onDone }: { market: MarketJson; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<VoidPreviewJson | null>(null);
  const ended = market.status === 'resolved' || market.status === 'voided';

  // Asked again after each trade, and after a refused action: what a void moves changes with them.
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (ended) return;
    let live = true;
    fetch(`/api/v1/markets/${market.id}/void/preview`)
      .then((res) => (res.ok ? (res.json() as Promise<VoidPreviewJson>) : null))
      .then((body) => live && setPreview(body))
      .catch(() => live && setPreview(null));
    return () => {
      live = false;
    };
  }, [ended, market.id, market.orderCount, asked]);

  if (ended) return null;

  async function send(action: 'pause' | 'resume' | 'void') {
    setBusy(true);
    setError(null);
    try {
      const body = action === 'void' ? { reason, maxShortfallMicro: preview?.shortfallMicro ?? '0' } : { reason };
      const res = await fetch(`/api/v1/markets/${market.id}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const answer = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        throw new Error(answer?.error?.message ?? `request failed (${res.status})`);
      }
      setReason('');
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setAsked((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }

  const missing = !reason.trim();
  const shortfall = preview ? BigInt(preview.shortfallMicro) : 0n;
  const owed = preview?.clawbacks.filter((c) => BigInt(c.owedMicro) > 0n) ?? [];
  const tooLarge = preview ? BigInt(preview.payoutMicro) > BigInt(preview.maxPayoutMicro) : false;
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
      {preview?.stake && <Note ok={false}>You traded in this market or opened it: another admin must void it.</Note>}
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
          description={
            <>
              It ends for good without an outcome, and every order is reversed: {preview?.refunds.length ?? 0}{' '}
              {preview?.refunds.length === 1 ? 'account gets' : 'accounts get'} back what they paid in net, the creator
              its collateral{preview ? ` (${money(BigInt(preview.creatorMicro))})` : ''}
              {owed.length > 0 && `, and ${owed.length} that took out more than they paid in pay it back`}. Submissions
              that only this market counts end. This can’t be undone.
              {owed.length > 0 && (
                // Spans, not a list: the dialog's description is a paragraph.
                <span className="mt-2 block">
                  Taken back:
                  <span className="mt-1 block max-h-40 overflow-y-auto pl-3">
                    {owed.map((c) => (
                      <span key={c.handle} className="block">
                        @{c.handle}: {money(BigInt(c.owedMicro))}
                        {BigInt(c.debtMicro) > 0n && (
                          <span className="text-down"> ({money(BigInt(c.debtMicro))} of it as debt)</span>
                        )}
                      </span>
                    ))}
                  </span>
                </span>
              )}
              {shortfall > 0n && (
                <b className="mt-2 block text-down">
                  Warning: {money(shortfall)} can’t be taken from the balances of traders who already spent it. Their
                  balances go below 0 by that much: they can sell, but not buy, until they have repaid it.
                </b>
              )}
              {tooLarge && preview && (
                <b className="mt-2 block text-down">
                  It would pay out {money(BigInt(preview.payoutMicro))}, more than the{' '}
                  {money(BigInt(preview.maxPayoutMicro))} one void may: it will be refused.
                </b>
              )}
            </>
          }
          confirm={shortfall > 0n ? `Void, leaving ${money(shortfall)} of debt` : 'Void market'}
          onConfirm={() => void send('void')}
        >
          <Button size="md" className="bg-down" disabled={busy || missing || !preview || preview.stake || tooLarge}>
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
