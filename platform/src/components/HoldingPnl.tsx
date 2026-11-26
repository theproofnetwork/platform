'use client';

import { useSyncExternalStore } from 'react';
import { CURRENCY, signedMoney, signedPctOf } from '@/lib/format';

/**
 * Whether the home page's holdings show their P/L in percent or in the
 * currency: one choice for every holding on the page, which a click on any of
 * them flips, as the positions table's header does.
 */
let absolute = false;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const flip = () => {
  absolute = !absolute;
  for (const l of listeners) l();
};

/**
 * A holding's P/L, green or red: what selling it all now would pay against
 * what it cost (`positionChange`), the same figure as the portfolio's. In
 * percent of the cost; a click shows it in the currency.
 */
export function HoldingPnl({ changeMicro, basisMicro }: { changeMicro: string; basisMicro: string }) {
  const showAbsolute = useSyncExternalStore(
    subscribe,
    () => absolute,
    () => false,
  );
  const change = BigInt(changeMicro);
  const basis = BigInt(basisMicro);
  const shown = showAbsolute || basis <= 0n ? signedMoney(change) : signedPctOf(change, basis);
  // A change too small to show (−0.0%, −\$0.00) is no change: grey, without a sign.
  const zero = !/[1-9]/.test(shown);
  const color = zero ? 'text-muted' : change < 0n ? 'text-down' : 'text-up';
  return (
    <button
      type="button"
      onClick={flip}
      title={showAbsolute ? 'Show the change in percent' : `Show the change in ${CURRENCY}`}
      className={`relative z-10 cursor-pointer font-mono ${color} hover:underline`}
    >
      {zero ? shown.replace(/^[+−-]/, '') : shown}
    </button>
  );
}
