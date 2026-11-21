'use client';

import { SignInLink } from '@/components/SignInLink';
import { useState } from 'react';
import { useOrder } from '@/components/orders';
import { sharesForStake, useQuote } from '@/components/quote';
import type { MarketJson } from '@/components/market-types';
import { OUTCOME, ui } from '@/components/ui';
import { payoutReturn, pct, qed, UNIT } from '@/lib/format';
import { formatMicro, MICRO_PER_UNIT, parseUnits } from '@/lib/money';

/** One button of a segmented control: the selected one filled in its outcome's colour. */
function segment(on: boolean, fill: string): string {
  return `flex-1 cursor-pointer border px-1 py-[5px] font-sans text-sm leading-[normal] ${on ? fill : 'border-rule bg-white'}`;
}

/** The stake the box opens with, unless the balance is smaller (`defaultStake`). */
const DEFAULT_STAKE_MICRO = 100n * MICRO_PER_UNIT;

/** 100, or the whole balance when that is less, cut to cents and written without a needless ".00". */
function defaultStake(cashMicro: bigint | null): string {
  const micro =
    cashMicro !== null && cashMicro < DEFAULT_STAKE_MICRO ? (cashMicro > 0n ? cashMicro : 0n) : DEFAULT_STAKE_MICRO;
  return formatMicro(micro).replace(/\.00$/, '');
}

/**
 * Ported from acceptodds. Buy YES or NO by stake: the viewer names what to
 * spend, never a share count, and sees what it pays if that outcome wins. It
 * only buys; selling is from the viewer's position. What it shows is what the
 * engine charges: the order is sent with the quote it showed as `maxCostMicro`.
 */
export function TradeBox({
  market,
  cashMicro,
  signedIn,
  onFilled,
}: {
  market: MarketJson;
  /** The viewer's balance; `null` when signed out. */
  cashMicro: bigint | null;
  signedIn: boolean;
  onFilled: () => void;
}) {
  const [idx, setIdx] = useState(0);
  // Until the viewer types, the stake follows the balance, which drops with every fill.
  const [typed, setStake] = useState<string | null>(null);
  const stake = typed ?? defaultStake(cashMicro);
  const outcome = market.outcomes[idx];
  const look = OUTCOME[outcome.label];
  const label = outcome.label.toUpperCase();
  const budget = parseUnits(stake);
  const { send, busy, note } = useOrder(market.id, onFilled);
  // The shares the stake buys on the board as last polled, rounded down. The
  // quote then prices them on the live board, and that quote bounds the order.
  const size = budget && budget > 0n ? sharesForStake(market, idx, budget) : null;
  const signed = size && size > 0n ? size : null;
  const current = useQuote(market.id, outcome.label, signed, market.outcomes);
  const cost = current ? BigInt(current.costMicro) : null;
  const short = cashMicro !== null && cost !== null && cost > cashMicro;
  const payoutRet = current && cost !== null ? payoutReturn(BigInt(current.sharesMicro), cost) : null;

  return (
    <div className={ui.box}>
      <h3 className={ui.boxHeading}>Place a bet</h3>
      <div className="mb-2 flex gap-1.5">
        {market.outcomes.map((o, i) => (
          <button
            key={o.id}
            aria-pressed={i === idx}
            className={segment(i === idx, OUTCOME[o.label].fill)}
            onClick={() => setIdx(i)}
          >
            {o.label.toUpperCase()} {pct(o.price)}
          </button>
        ))}
      </div>
      {/* "stake 100 credits": the number is an input sized to what is typed, marked by a dashed underline. */}
      <div className="mx-auto my-4 w-fit">
        <label className="flex cursor-text items-baseline justify-center gap-2 text-2xl font-semibold text-muted">
          stake
          <input
            inputMode="decimal"
            value={stake}
            onChange={(e) => setStake(e.target.value)}
            placeholder="0"
            aria-label={`stake in ${UNIT}`}
            style={{ width: `${Math.max(stake.length, 1) + 1}ch` }}
            className="min-w-0 border-0 border-b-2 border-dashed border-rule-strong bg-transparent p-0 text-center font-mono text-4xl text-accent outline-none placeholder:text-faint hover:border-solid hover:border-accent focus:border-solid focus:border-accent"
          />
          <span className="font-mono">{UNIT}</span>
        </label>
        {cashMicro !== null && (
          <div className={`mt-3 text-center text-sm font-bold ${short ? 'text-down' : 'text-faint'}`}>
            out of{' '}
            <span className="font-mono">
              {qed(cashMicro)} {UNIT}
            </span>{' '}
            balance
          </div>
        )}
      </div>

      {cost !== null && current && (
        <>
          <div className={ui.kv}>
            <span>Payout if {label}</span>
            <b>
              {qed(BigInt(current.sharesMicro))} {UNIT}
              {payoutRet && <span className="ml-1.5 font-normal text-muted">({payoutRet})</span>}
            </b>
          </div>
          <div className={ui.kv}>
            <span>Price</span>
            <span>
              {pct(current.priceBefore, true)} → {pct(current.priceAfter, true)}
            </span>
          </div>
        </>
      )}
      {short && (
        <div className={ui.note(false)}>
          Not enough credits: this costs {qed(cost!)} and you have {qed(cashMicro!)} {UNIT}.
        </div>
      )}

      {!signedIn ? (
        <SignInLink className={ui.btn()}>Sign in to trade</SignInLink>
      ) : (
        <button
          className={ui.btn({ fill: look.strong })}
          disabled={!current || busy || short}
          onClick={() => current && signed !== null && send(outcome.label, signed.toString(), current.costMicro)}
        >
          {busy ? '…' : `Stake ${cost !== null ? qed(cost) : ''} ${UNIT} on ${label}`}
        </button>
      )}
      {cost !== null && signedIn && (
        <div className={ui.fine}>Refused if the price moves against you before it fills.</div>
      )}
      {note && <div className={ui.note(note.ok)}>{note.text}</div>}
    </div>
  );
}
