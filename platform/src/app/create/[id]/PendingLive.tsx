'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Button, ConfirmDialog, Fine, KeyValue, Note, Panel } from '@/components/ui';
import { PENDING_FAILED, pathOf, PENDING_LABEL, type PendingMarketJson } from '@/lib/create-market';
import { clock, day, money } from '@/lib/format';
import { createPath, userPath } from '@/lib/paths';
import { track } from '@/lib/track';

const lowerFirst = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);

/** How often the page asks while the statement is checked. */
const POLL_MS = 5_000;

/**
 * A pending market's page (issue #72). While the verifier checks the
 * statement it asks every few seconds; when the market opens the page links
 * to it, and when it fails it says why.
 */
export function PendingLive({ initial, mine }: { initial: PendingMarketJson; mine: boolean }) {
  const router = useRouter();
  const [p, setP] = useState(initial);
  const [note, setNote] = useState<string | null>(null);
  const checking = p.status === 'checking';

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/v1/pending-markets/${p.id}`, { credentials: 'omit' });
      if (res.ok) {
        const next: PendingMarketJson = await res.json();
        setP(next);
        if (mine && next.status === 'opened') router.refresh();
      }
    } catch {
      // The next poll tries again.
    }
  }, [mine, p.id, router]);

  useEffect(() => {
    if (!checking) return;
    const t = setInterval(() => document.visibilityState === 'visible' && void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [checking, refresh]);

  async function cancel() {
    setNote(null);
    try {
      const res = await fetch(`/api/v1/pending-markets/${p.id}`, { method: 'DELETE' });
      const body = await res.json().catch(() => null);
      if (res.ok) {
        track('pending_market_cancelled');
        setP(body);
        return;
      }
      setNote(body?.error?.message ?? 'Something went wrong.');
    } catch {
      setNote('The request failed. Check your connection and try again.');
    }
  }

  return (
    <>
      <div className="mt-2 text-left font-mono text-[13px] text-muted">
        <Link href={createPath} className="hover:underline">
          ← Create
        </Link>
      </div>
      <h1 className="mt-2 mb-1 text-center text-[30px] leading-tight font-normal max-sm:text-2xl">
        {p.challenge.title}
      </h1>
      <p className="mt-2 text-center font-mono text-[13px] text-muted">
        a market due {day(p.dueAt)} · {p.verifier.name} · asked by{' '}
        <Link href={userPath(p.creator)} className="hover:underline">
          @{p.creator}
        </Link>
      </p>

      <div className="mx-auto mt-8 max-w-[560px]">
        <Panel title={PENDING_LABEL[p.status]} aria-live="polite">
          {p.status === 'checking' && (
            <>
              <p className="flex items-center gap-2">
                <span aria-hidden className="inline-block size-2 animate-pulse rounded-full bg-ink" />
                The verifier is checking that it can judge this statement.
              </p>
              <Fine>
                This usually takes a few minutes, and can take longer. You can leave this page: the market opens by
                itself when the check passes{mine ? ', and we email you either way' : ''}.
              </Fine>
            </>
          )}
          {p.status === 'opened' && p.market && (
            <>
              <p>The verifier checked the statement, and the market is open.</p>
              <Button asChild className="mt-3">
                <Link href={pathOf(p.market.url)}>Go to the market</Link>
              </Button>
            </>
          )}
          {p.status === 'failed' && (
            <>
              <p>
                The market was not opened
                {p.reason && PENDING_FAILED[p.reason]
                  ? `: ${lowerFirst(PENDING_FAILED[p.reason].replace(/\.$/, ''))}.`
                  : '.'}
              </p>
              {p.message && (
                <pre className="scroll-shade-x mt-2 overflow-x-auto border border-rule p-2 font-mono text-xs whitespace-pre-wrap [--shade-bg:#fff]">
                  {p.message}
                </pre>
              )}
              <Fine>Nothing was charged for it.</Fine>
              {mine && (
                <Button asChild variant="outline" size="md" className="mt-3 inline-block">
                  <Link href={createPath}>Open a market again</Link>
                </Button>
              )}
            </>
          )}
          {p.status === 'cancelled' && (
            <p>{mine ? 'You cancelled it.' : 'Its creator cancelled it.'} Nothing was charged.</p>
          )}

          <div className="mt-4 border-t border-rule pt-2">
            <KeyValue label="Due">
              <span>
                {day(p.dueAt)}, {clock(p.dueAt)} UTC
              </span>
            </KeyValue>
            <KeyValue
              label={
                p.status === 'opened'
                  ? 'Collateral paid by the creator'
                  : p.status === 'checking'
                    ? 'Maximum collateral cost for the creator'
                    : 'Collateral charged'
              }
            >
              <span>{money(p.status === 'cancelled' || p.status === 'failed' ? 0n : p.collateralMicro)}</span>
            </KeyValue>
            <KeyValue label="Asked">
              <span>
                {day(p.createdAt)}, {clock(p.createdAt)} UTC
              </span>
            </KeyValue>
            {p.decidedAt && (
              <KeyValue label="Decided">
                <span>
                  {day(p.decidedAt)}, {clock(p.decidedAt)} UTC
                </span>
              </KeyValue>
            )}
          </div>
        </Panel>

        {mine && checking && (
          <div className="mt-2 text-right">
            <ConfirmDialog
              title="Cancel this market?"
              description="It won’t open when the check passes. The check itself goes on, and its cost is not refunded."
              confirm="Cancel market"
              onConfirm={() => void cancel()}
            >
              <Button variant="quiet">cancel</Button>
            </ConfirmDialog>
          </div>
        )}
        {note && <Note ok={false}>{note}</Note>}
        <Fine className="text-center">
          The same as JSON:{' '}
          <a href={`/api/v1/pending-markets/${p.id}`} className="underline">
            GET /api/v1/pending-markets/{p.id.slice(0, 8)}…
          </a>
        </Fine>
      </div>
    </>
  );
}
