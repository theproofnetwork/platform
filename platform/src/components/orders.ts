'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { bonusPaidLine } from '@/lib/daily-bonus';
import { money, pairs, shares } from '@/lib/format';
import type { OutcomeLabel } from './market-types';
import { track } from '@/lib/track';

/** What the order endpoint's error codes mean, to a person. */
export const MESSAGES: Record<string, string> = {
  slippage_exceeded: 'The price moved before your order arrived. Check the new quote and try again.',
  insufficient_balance: 'Not enough money for this order.',
  insufficient_shares: 'You can only sell shares you hold.',
  market_not_open: 'This market is not open.',
  market_paused: 'An admin has paused this market: no trading until it is resumed.',
  unauthorized: 'You are signed out: your session has ended.',
  rate_limited: 'Too many requests. Wait a moment.',
};

/** `bonus`: the line for the daily trading bonus the order earned (#223), when it earned one. */
export type OrderResult = { ok: boolean; text: string; code?: string; bonus?: string | null };

/**
 * What a refused order means to the page: the message, whether a retry may
 * keep the idempotency key (after a 429, or a 5xx, which a gateway can send after
 * the order committed; any other refusal is final, the next attempt is a new
 * order), and whether to refresh the server-rendered
 * page. A 401 means the session ended meanwhile: refreshing shows it in the
 * navbar and the trade box, which then offers to sign in (issue #48).
 */
export function refusal(
  status: number,
  body: { error?: { code?: string; message?: string } } | null,
): { result: OrderResult; keepKey: boolean; unknown: boolean; refresh: boolean } {
  const code = body?.error?.code ?? (status === 401 ? 'unauthorized' : undefined);
  return {
    result: {
      ok: false,
      code,
      text: (code && MESSAGES[code]) ?? body?.error?.message ?? 'Something went wrong.',
    },
    keepKey: status === 429 || status >= 500,
    unknown: status >= 500,
    refresh: status === 401,
  };
}

/**
 * Ported from acceptodds. Sends orders to one market: positive `sharesMicro`
 * buys, negative sells. Every order carries the quote its sender showed as
 * `maxCostMicro`, so it fills at the shown price or better, or not at all.
 *
 * One idempotency key per order: the same order retried after a network error
 * keeps it, so it cannot fill twice; any other order gets a new one.
 */
export function useOrder(marketId: string, onFilled: () => void) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<OrderResult | null>(null);
  const idempotencyKey = useRef<{ order: string; key: string } | null>(null);

  async function send(outcome: OutcomeLabel, sharesMicro: string, maxCostMicro: string): Promise<OrderResult> {
    setBusy(true);
    setNote(null);
    const order = `${outcome}:${sharesMicro}:${maxCostMicro}`;
    if (idempotencyKey.current?.order !== order) idempotencyKey.current = { order, key: crypto.randomUUID() };
    let result: OrderResult;
    try {
      const res = await fetch(`/api/v1/markets/${marketId}/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ outcome, sharesMicro, maxCostMicro, idempotencyKey: idempotencyKey.current.key }),
      });
      const body = await res.json();
      const label = outcome.toUpperCase();
      if (res.ok) {
        const c = BigInt(body.costMicro);
        // The fee (#408): on top of a buy's cost and out of a sell's proceeds, said in what the order did.
        const fee = BigInt(body.feeMicro ?? '0');
        const withFee = fee > 0n ? ` (with a fee of ${money(fee)})` : '';
        const sell = sharesMicro.startsWith('-');
        // The pairs the order closed (#218): paid 1 each, on top of the cost.
        const closed = BigInt(body.redeemedPairsMicro ?? '0');
        const other = outcome === 'yes' ? 'NO' : 'YES';
        track('order_placed', { side: sell ? 'sell' : 'buy', outcome });
        result = {
          ok: true,
          text: sell
            ? `Sold ${shares(sharesMicro.slice(1), 2)} ${label} for ${money(-c - fee)}${fee > 0n ? ` after a fee of ${money(fee)}` : ''}.`
            : closed > 0n
              ? `Staked ${money(c + fee)} on ${label}${withFee}. It closed ${pairs(closed)} of your ${other} and returned ${money(BigInt(body.redeemPayoutMicro))}.`
              : `Staked ${money(c + fee)} on ${label}${withFee}: pays ${money(BigInt(sharesMicro))} if it resolves ${label}.`,
          bonus: bonusPaidLine(body.dailyBonus),
        };
        idempotencyKey.current = null;
        onFilled();
        router.refresh(); // the balance in the navbar
      } else {
        track('order_refused', { reason: String(body.error?.code ?? res.status) });
        const refused = refusal(res.status, body);
        result = refused.result;
        if (!refused.keepKey) idempotencyKey.current = null;
        if (refused.refresh) router.refresh();
      }
    } catch {
      result = { ok: false, text: 'Network error. Your order may or may not have gone through; check your trades.' };
    }
    setBusy(false);
    setNote(result);
    return result;
  }

  return { send, busy, note };
}
