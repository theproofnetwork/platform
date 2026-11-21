'use client';

import { useState } from 'react';
import type { PositionJson, QuoteJson } from '@/components/market-types';
import { useOrder } from '@/components/orders';
import { OUTCOME, ui } from '@/components/ui';
import { pct, qed, UNIT, shares } from '@/lib/format';

/**
 * The viewer's positions in one market. The mark (`shares × price`) and what
 * selling it all pays are different numbers and shown as such (AGENTS.md invariant 6).
 */
export function Positions({
  marketId,
  positions,
  tradable,
  onFilled,
}: {
  marketId: string;
  positions: PositionJson[];
  tradable: boolean;
  onFilled: () => void;
}) {
  const { send, busy, note } = useOrder(marketId, onFilled);
  const [quoting, setQuoting] = useState(false);

  // Sell everything: quote the sale on the live board, then send that quote as the bound.
  async function sellAll(p: PositionJson) {
    setQuoting(true);
    const sharesMicro = `-${p.sharesMicro}`;
    const res = await fetch(`/api/v1/markets/${marketId}/quote`, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ outcome: p.outcome, sharesMicro }),
    }).catch(() => null);
    setQuoting(false);
    if (!res?.ok) return;
    const q = (await res.json()) as QuoteJson;
    await send(p.outcome, sharesMicro, q.costMicro);
  }

  return (
    <div className="overflow-x-auto">
      <table className={ui.table}>
        <caption className={ui.tableCaption}>
          <b>Table 1.</b> Your positions in this market.
        </caption>
        <thead>
          <tr>
            <th className={ui.th()}>Outcome</th>
            <th className={ui.th(true)}>Shares</th>
            <th className={ui.th(true)}>Price</th>
            <th className={ui.th(true)}>Mark</th>
            <th className={ui.th(true)}>Sells for</th>
            {tradable && <th className={ui.th()} />}
          </tr>
        </thead>
        <tbody className="font-mono text-[13px] whitespace-nowrap">
          {positions.map((p) => (
            <tr key={p.outcome}>
              <td className={`${ui.td} ${OUTCOME[p.outcome].text}`}>{p.outcome.toUpperCase()}</td>
              <td className={`${ui.td} text-right`}>{shares(p.sharesMicro, 2)}</td>
              <td className={`${ui.td} text-right`}>{pct(p.price, true)}</td>
              <td className={`${ui.td} text-right`}>
                {qed(p.markMicro)} {UNIT}
              </td>
              <td className={`${ui.td} text-right`}>
                {p.saleValueMicro === null ? '—' : `${qed(p.saleValueMicro)} ${UNIT}`}
              </td>
              {tradable && (
                <td className={`${ui.td} text-right font-sans`}>
                  <button className={ui.linkBtn} disabled={busy || quoting} onClick={() => void sellAll(p)}>
                    Sell all
                  </button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {note && <div className={ui.note(note.ok)}>{note.text}</div>}
    </div>
  );
}
