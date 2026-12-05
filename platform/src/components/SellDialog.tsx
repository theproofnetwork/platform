'use client';

import { useState } from 'react';
import type { OrderResult } from './orders';
import type { PositionJson } from './market-types';
import { OUTCOME } from './outcome';
import { useQuote } from './quote';
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Fine,
  Input,
  KeyValue,
  Note,
  SegmentedControl,
} from './ui';
import { soldBasis } from '@/lib/cost-basis';
import { money, multiple, pct, qed, shares, signedMoney, signedQed } from '@/lib/format';
import { parseUnits } from '@/lib/money';
import { track } from '@/lib/track';

/** The preset parts of a holding to sell, in percent, then a number of the viewer's own. */
export const SELL_PICKS = ['10', '50', '100', 'custom'] as const;
export type SellPick = (typeof SELL_PICKS)[number];

/**
 * The shares a pick sells out of `heldMicro`: a percentage of the holding
 * (rounded down, so never more than is held), or the typed number. `null`
 * for nothing to sell: zero, unreadable, or `tooMany`, more than is held.
 */
export function sellSize(
  heldMicro: bigint,
  pick: SellPick,
  custom: string,
): { sizeMicro: bigint | null; tooMany: boolean } {
  const amount =
    pick === 'custom' ? parseUnits(custom) : pick === '100' ? heldMicro : (heldMicro * BigInt(pick)) / 100n;
  const tooMany = amount !== null && amount > heldMicro;
  return { sizeMicro: amount !== null && amount > 0n && !tooMany ? amount : null, tooMany };
}

/**
 * Ported from acceptodds' `SellModal`. Sell some or all of one position: 10,
 * 50 or 100% of it, or a number of shares, never more than is held. The sale
 * is quoted live and sent with that quote as its bound, as a buy is; the
 * profit is against what the sold shares cost (their share of the basis),
 * never a mark (AGENTS.md invariant 6).
 */
export function SellDialog({
  position,
  busy,
  onSell,
}: {
  position: PositionJson;
  busy: boolean;
  /** Sends the sell; resolves to how it went, to close on success or show why not. */
  onSell: (sharesMicro: string, maxCostMicro: string) => Promise<OrderResult>;
}) {
  const [open, setOpen] = useState(false);
  const [pick, setPick] = useState<SellPick>('100');
  const [custom, setCustom] = useState('');
  const [error, setError] = useState<string | null>(null);

  const label = position.outcome.toUpperCase();
  const held = BigInt(position.sharesMicro);
  const { sizeMicro: size, tooMany } = sellSize(held, pick, custom);
  // Re-quoted on every poll of the positions, whose price moves with the board.
  const quote = useQuote(position.marketId, position.outcome, open && size !== null ? -size : null, position.price);
  const proceeds = quote ? -BigInt(quote.costMicro) : null;
  const cost = size !== null ? soldBasis(BigInt(position.costBasisMicro), held, size) : null;
  const gain = proceeds !== null && cost !== null && cost > 0n ? proceeds - cost : null;

  async function sell() {
    if (!quote || size === null) return;
    setError(null);
    // How much of the position: the order itself is counted as `order_placed`.
    track('sell_sized', { target: pick });
    const r = await onSell((-size).toString(), quote.costMicro);
    if (r.ok) setOpen(false);
    else setError(r.text);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        setError(null);
        if (o) track('sell_opened');
      }}
    >
      <DialogTrigger asChild>
        <Button variant="link" className="max-sm:-mx-2 max-sm:-my-3 max-sm:px-2 max-sm:py-3">
          Sell
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle className="mb-1 font-serif text-lg font-normal">
          Sell <span className={OUTCOME[position.outcome].text}>{label}</span> @ {position.marketLabel}
        </DialogTitle>
        <div className="mb-3 text-muted">{position.problemTitle}</div>
        <KeyValue label="You hold">
          <span className="font-mono">{shares(held, 2)} shares</span>
        </KeyValue>
        <SegmentedControl
          aria-label="How much to sell"
          className="my-2"
          value={pick}
          onValueChange={setPick}
          options={SELL_PICKS.map((p) => ({ value: p, label: p === 'custom' ? 'custom' : `${p}%` }))}
        />
        {pick === 'custom' && (
          <Input
            data-autofocus
            inputMode="decimal"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            aria-label="Shares to sell"
            placeholder={`shares, up to ${shares(held, 2)}`}
          />
        )}
        {tooMany && <Note ok={false}>You hold only {shares(held, 2)} shares.</Note>}

        {size !== null && (
          <div className="mt-2">
            <KeyValue label="Shares">
              <span className="font-mono">{shares(size, 2)}</span>
            </KeyValue>
            <KeyValue label="You receive">
              <b>{proceeds !== null ? money(proceeds) : '…'}</b>
            </KeyValue>
            {gain !== null && proceeds !== null && cost !== null && (
              <KeyValue label="Profit">
                <span className={`font-mono ${gain < 0n ? 'text-down' : gain > 0n ? 'text-up' : ''}`}>
                  {signedMoney(gain)} ({multiple(proceeds, cost)})
                </span>
              </KeyValue>
            )}
            {/* The quote's prices are those of the outcome sold, not YES's (#384): the label says so. */}
            {quote && (
              <KeyValue label={`${label} price`}>
                <span>
                  {pct(quote.priceBefore, true)} → {pct(quote.priceAfter, true)}
                </span>
              </KeyValue>
            )}
          </div>
        )}

        <Button disabled={!quote || size === null || busy} onClick={() => void sell()}>
          {busy ? '…' : size !== null ? `Sell ${shares(size, 2)} ${label}` : 'Sell'}
        </Button>
        {proceeds !== null && <Fine as="div">Refused if the proceeds fall below {money(proceeds)}.</Fine>}
        {error && <Note ok={false}>{error}</Note>}
      </DialogContent>
    </Dialog>
  );
}
