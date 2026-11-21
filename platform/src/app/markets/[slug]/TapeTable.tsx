'use client';

import type { FillJson } from '@/components/market-types';
import { OUTCOME, ui } from '@/components/ui';
import { ago, pct, shares } from '@/lib/format';

/**
 * Ported from acceptodds. The market's last fills as a booktabs table, newest
 * first. A sell is a fill with negative shares; it is shown as a sell of their size.
 */
export function TapeTable({ fills, n }: { fills: FillJson[]; n: number }) {
  if (fills.length === 0) return <div className={ui.empty}>No trades yet.</div>;
  return (
    <table className={ui.table}>
      <caption className={ui.tableCaption}>
        <b>Table {n}.</b> The last {fills.length} {fills.length === 1 ? 'fill' : 'fills'}, newest first. Price is the
        traded outcome&apos;s, before and after.
      </caption>
      <thead>
        <tr>
          <th className={ui.th()}>Ago</th>
          <th className={ui.th()}>Side</th>
          <th className={ui.th(true)}>Shares</th>
          <th className={ui.th()}>Outcome</th>
          <th className={ui.th(true)}>Price</th>
        </tr>
      </thead>
      <tbody className="font-mono text-[13px] whitespace-nowrap">
        {fills.map((o) => {
          const sell = o.sharesMicro.startsWith('-');
          return (
            <tr key={o.id}>
              <td className={`${ui.td} text-subtle`} suppressHydrationWarning>
                {ago(o.createdAt)}
              </td>
              <td className={`${ui.td} ${sell ? 'text-down' : 'text-up'}`}>{sell ? 'sell' : 'buy'}</td>
              <td className={`${ui.td} text-right`}>{shares(sell ? o.sharesMicro.slice(1) : o.sharesMicro, 2)}</td>
              <td className={`${ui.td} ${OUTCOME[o.outcome].text}`}>{o.outcome.toUpperCase()}</td>
              <td className={`${ui.td} text-right`}>
                <span className="text-muted">{pct(o.priceBefore, true)} →</span> {pct(o.priceAfter, true)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
