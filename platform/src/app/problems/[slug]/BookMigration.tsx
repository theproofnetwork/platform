'use client';

import { useEffect, useState } from 'react';
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Fine,
  KeyValue,
  Note,
} from '@/components/ui';
import { money, shares } from '@/lib/format';

/**
 * An admin moves a running LMSR market to the order book (issue #219, `server/book-migration.ts`), from the
 * "Market maker" panel. It reads what the move would do from `GET /admin/markets/migrate-to-book` and asks before
 * `POST`ing it, with a warning and an "I understand" box. Money does
 * not move: the dialog says so, and what changes (limit orders, the fade, one level boundary snapped to the price).
 */

interface PlanJson {
  price: number;
  snappedFrom: number | null;
  snap: number;
  bid: number | null;
  ask: number | null;
}

interface CandidateJson {
  marketId: string;
  slug: string;
  problemTitle: string;
  dueAt: string;
  maker: string;
  b: number;
  collateralMicro: string;
  sharesMicro: string[];
  eligible: boolean;
  code: string | null;
  reason: string | null;
  plan: PlanJson | null;
}

interface ResultJson {
  marketId: string;
  status: 'migrated' | 'skipped' | 'failed';
  code: string | null;
  message: string | null;
}

const ENDPOINT = '/api/v1/admin/markets/migrate-to-book';

async function fetchCandidates(marketId?: string, signal?: AbortSignal): Promise<CandidateJson[]> {
  const res = await fetch(marketId ? `${ENDPOINT}?marketId=${encodeURIComponent(marketId)}` : ENDPOINT, {
    credentials: 'same-origin',
    signal,
  });
  const body = (await res.json().catch(() => null)) as { items?: CandidateJson[]; error?: { message?: string } } | null;
  if (!res.ok || !body?.items) throw new Error(body?.error?.message ?? `request failed (${res.status})`);
  return body.items;
}

async function migrate(marketIds: string[]): Promise<ResultJson[]> {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ marketIds }),
  });
  const body = (await res.json().catch(() => null)) as { results?: ResultJson[]; error?: { message?: string } } | null;
  if (!res.ok || !body?.results) throw new Error(body?.error?.message ?? `request failed (${res.status})`);
  return body.results;
}

/** `b` is in micro-units; shown in $𝕚, as the collateral is. */
const liquidity = (b: number) => (b / 1e6).toFixed(2);
/** A price to two decimals of a percent: a snap is a few hundredths of a point. */
const pct = (p: number) => `${(p * 100).toFixed(2)}%`;
/** A snap in points of price: 0.0005 is "0.05 points". */
const points = (snap: number) => `${(snap * 100).toFixed(2)} points`;
const SKIPPED: Record<string, string> = {
  already_book: 'already an order book',
  market_already_resolved: 'resolved',
  market_not_open: 'ended, or a submission passed',
  market_closed: 'past its due date',
  invalid_market: 'price past 99% or 1%',
  not_found: 'not found',
};
const why = (code: string | null, message: string | null) => (code && SKIPPED[code]) ?? message ?? 'not moved';

/** What changes and what does not. */
function Warning() {
  return (
    <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
      <li>Positions and balances do not change.</li>
      <li>Limit orders become possible.</li>
      <li>The market maker may pull its quotes where traders’ orders give the depth (the fade).</li>
      <li>It cannot be moved back to the LMSR.</li>
    </ul>
  );
}

function Understand({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <Checkbox className="mt-4" checked={checked} onCheckedChange={onChange}>
      I understand
    </Checkbox>
  );
}

/** One market: a button in the panel and its dialog. `onDone` reads the market again after the move. */
export function MigrateMarket({ marketId, onDone }: { marketId: string; onDone?: () => void }) {
  const [open, setOpen] = useState(false);
  const [found, setFound] = useState<CandidateJson | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    fetchCandidates(marketId, abort.signal)
      .then((items) => setFound(items[0] ?? null))
      .catch((e: Error) => !abort.signal.aborted && setError(e.message));
    return () => abort.abort();
  }, [open, marketId]);

  // Each opening starts afresh.
  const openWith = (next: boolean) => {
    if (next) {
      setFound(null);
      setError(null);
      setSure(false);
    }
    setOpen(next);
  };

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const [result] = await migrate([marketId]);
      if (result?.status !== 'migrated')
        throw new Error(`Not moved: ${why(result?.code ?? null, result?.message ?? null)}.`);
      setOpen(false);
      onDone?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const plan = found?.plan;
  return (
    <Dialog open={open} onOpenChange={openWith}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="md" className="mt-3 w-full max-sm:min-h-11">
          Move to order book…
        </Button>
      </DialogTrigger>
      <DialogContent closedby="closerequest" className="w-[min(440px,calc(100vw-32px))] p-5">
        <DialogTitle className="font-serif text-lg font-normal text-ink">
          Move this market to the order book
        </DialogTitle>
        {!found && !error && <p className="mt-3 text-muted">Reading the market…</p>}
        {found && (
          <div className="mt-3">
            <KeyValue label="Price now">{plan ? pct(plan.price) : '–'}</KeyValue>
            <KeyValue label="Price after">{plan ? `${pct(plan.price)} (unchanged)` : '–'}</KeyValue>
            {plan && (
              <KeyValue label="Best bid / ask after">
                {plan.bid === null ? '–' : pct(plan.bid)} / {plan.ask === null ? '–' : pct(plan.ask)}
              </KeyValue>
            )}
            <KeyValue label="Liquidity b">{liquidity(found.b)}</KeyValue>
            <KeyValue label="Collateral">{money(found.collateralMicro)}</KeyValue>
            <KeyValue label="Open interest">
              {shares(found.sharesMicro[0], 2)} YES · {shares(found.sharesMicro[1], 2)} NO
            </KeyValue>
            {plan && (
              <Fine>
                {plan.snappedFrom === null
                  ? 'No level boundary of the book snaps.'
                  : `The nearest level boundary snaps ${points(plan.snap)} to the price (from ${pct(plan.snappedFrom)}).`}
              </Fine>
            )}
            {found.eligible ? (
              <>
                <Warning />
                <Understand checked={sure} onChange={setSure} />
              </>
            ) : (
              <Note ok={false} className="mt-3">
                It cannot move: {why(found.code, found.reason)}.
              </Note>
            )}
          </div>
        )}
        {error && (
          <Note ok={false} className="mt-3">
            {error}
          </Note>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" size="md" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            size="md"
            className="bg-down"
            disabled={!found?.eligible || !sure || busy}
            onClick={() => void confirm()}
          >
            {busy ? 'Moving…' : 'Move to order book'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
