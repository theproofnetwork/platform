'use client';

import { useState } from 'react';
import type { PositionJson, QuoteJson } from '@/components/market-types';
import { useOrder } from '@/components/orders';
import { OUTCOME } from '@/components/outcome';
import { Button, Note, Table, TableBody, TableCaption, Td, Th } from '@/components/ui';
import { pct, qed, UNIT, shares } from '@/lib/format';

/**
 * The viewer's positions in a problem's markets, each named by its market's
 * label ("NO @ by 31 Jan 2027"). The mark (`shares × price`) and what selling
 * it all pays are different numbers and shown as such (AGENTS.md invariant 6).
 */
export function Positions({ positions, onFilled }: { positions: PositionJson[]; onFilled: () => void }) {
  const tradable = positions.some((p) => p.marketStatus === 'open');
  return (
    <div className="overflow-x-auto">
      <Table>
        <TableCaption>
          <b>Table 1.</b> Your positions in this problem’s markets.
        </TableCaption>
        <thead>
          <tr>
            <Th>Position</Th>
            <Th numeric>Shares</Th>
            <Th numeric>Price</Th>
            <Th numeric>Mark</Th>
            <Th numeric>Sells for</Th>
            {tradable && <Th />}
          </tr>
        </thead>
        <TableBody>
          {positions.map((p) => (
            <Row key={`${p.marketId}:${p.outcome}`} p={p} tradable={tradable} onFilled={onFilled} />
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function Row({ p, tradable, onFilled }: { p: PositionJson; tradable: boolean; onFilled: () => void }) {
  const { send, busy, note } = useOrder(p.marketId, onFilled);
  const [quoting, setQuoting] = useState(false);

  // Sell everything: quote the sale on the live board, then send that quote as the bound.
  async function sellAll() {
    setQuoting(true);
    const sharesMicro = `-${p.sharesMicro}`;
    const res = await fetch(`/api/v1/markets/${p.marketId}/quote`, {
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
    <>
      <tr>
        <Td>
          <span className={OUTCOME[p.outcome].text}>{p.outcome.toUpperCase()}</span>{' '}
          <span className="text-muted">@ {p.marketLabel}</span>
        </Td>
        <Td numeric>{shares(p.sharesMicro, 2)}</Td>
        <Td numeric>{pct(p.price, true)}</Td>
        <Td numeric>
          {qed(p.markMicro)} {UNIT}
        </Td>
        <Td numeric>{p.saleValueMicro === null ? '—' : `${qed(p.saleValueMicro)} ${UNIT}`}</Td>
        {tradable && (
          <Td numeric className="font-sans">
            {p.marketStatus === 'open' && (
              <Button variant="link" disabled={busy || quoting} onClick={() => void sellAll()}>
                Sell all
              </Button>
            )}
          </Td>
        )}
      </tr>
      {note && (
        <tr>
          <td colSpan={tradable ? 6 : 5}>
            <Note ok={note.ok}>{note.text}</Note>
          </td>
        </tr>
      )}
    </>
  );
}
