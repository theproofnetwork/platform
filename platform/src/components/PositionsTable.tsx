'use client';

import Link from 'next/link';
import { useState } from 'react';
import { positionChange, type PositionJson } from './market-types';
import { useOrder, type OrderResult } from './orders';
import { OUTCOME } from './outcome';
import { SellDialog } from './SellDialog';
import {
  Badge,
  cn,
  FootnoteList,
  FootnoteRef,
  Footnotes,
  Note,
  Table,
  TableBody,
  TableCaption,
  Td,
  Th,
  ScrollArea,
} from './ui';
import { CURRENCY, money, pct, signedMoney, signedPctOf } from '@/lib/format';
import { marketPath } from '@/lib/paths';

/** The payout as a multiple of the stake, "(7.9×)"; nothing without a cost basis. */
function payoutMultiple(p: PositionJson): string | null {
  const basis = Number(p.costBasisMicro);
  return basis > 0 ? `(${(Number(p.sharesMicro) / basis).toFixed(1)}×)` : null;
}

/** Why a position has no value (issue #48): it can't be sold any more. */
const NO_SALE_VALUE = 'Its market has stopped trading; it pays out when it resolves.';

const pnlClass = (v: bigint | null) => (v === null || v === 0n ? '' : v < 0n ? 'text-down' : 'text-up');

/**
 * Ported from acceptodds' `PositionsTable`. The viewer's positions, one row
 * per outcome held: what it cost (`Staked`), the average price paid
 * (`Bought @`), the payout if that outcome wins (one unit of the currency a share), and how
 * it stands now: what selling it all would pay against what it cost, in
 * percent or in the currency (the header toggles). That is the real sale quote,
 * never the mark (AGENTS.md invariant 6), so right after a buy it is honestly
 * a little negative. A position in an open market can be sold in part or in
 * full (`SellDialog`).
 *
 * On a problem's page it lists that problem's positions; on `/portfolio`,
 * every one, with `showProblem` naming the problem each is in.
 */
export function PositionsTable({
  positions,
  caption,
  showProblem = false,
  onFilled = () => {},
}: {
  positions: PositionJson[];
  /** "<b>Table N.</b> …": the number depends on the page. */
  caption?: React.ReactNode;
  showProblem?: boolean;
  /** After a sell fills; `useOrder` already refreshes the server-rendered page. */
  onFilled?: () => void;
}) {
  const [absolute, setAbsolute] = useState(false);
  const [note, setNote] = useState<OrderResult | null>(null);
  return (
    <Footnotes>
      <ScrollArea>
        <Table>
          {caption && <TableCaption>{caption}</TableCaption>}
          <thead>
            <tr>
              <Th>Position</Th>
              <Th numeric className="pl-6 whitespace-nowrap">
                Staked
              </Th>
              <Th numeric className="pl-6 whitespace-nowrap">
                Bought @
                <FootnoteRef k="a" />
              </Th>
              <Th numeric className="pl-6 whitespace-nowrap">
                Payout
              </Th>
              <Th numeric className="pl-6 whitespace-nowrap">
                Value
                <FootnoteRef k="b" /> {/* Which way the value is shown: the current one underlined (#78). */}
                <span className="font-normal text-muted">
                  (
                  {([false, true] as const).map((abs, i) => (
                    <span key={String(abs)}>
                      {i > 0 && '/'}
                      <button
                        type="button"
                        aria-pressed={absolute === abs}
                        onClick={() => setAbsolute(abs)}
                        className={cn(
                          'cursor-pointer px-px hover:text-ink',
                          absolute === abs && 'text-ink underline underline-offset-2',
                        )}
                      >
                        {abs ? CURRENCY : '%'}
                      </button>
                    </span>
                  ))}
                  )
                </span>
              </Th>
              <Th />
            </tr>
          </thead>
          <TableBody>
            {positions.map((p) => (
              <Row
                key={`${p.marketId}:${p.outcome}`}
                p={p}
                showProblem={showProblem}
                absolute={absolute}
                onFilled={onFilled}
                onResult={setNote}
              />
            ))}
          </TableBody>
        </Table>
      </ScrollArea>
      <FootnoteList
        notes={[
          { k: 'a', text: 'Average price per share.' },
          { k: 'b', text: 'Sale value now minus cost.' },
          ...(positions.some((p) => p.saleValueMicro === null) ? [{ k: 'c', text: NO_SALE_VALUE }] : []),
        ]}
      />
      {note && <Note ok={note.ok}>{note.text}</Note>}
    </Footnotes>
  );
}

/** One position. Its own `useOrder`, since on `/portfolio` each row may be a different market. */
function Row({
  p,
  showProblem,
  absolute,
  onFilled,
  onResult,
}: {
  p: PositionJson;
  showProblem: boolean;
  absolute: boolean;
  onFilled: () => void;
  onResult: (r: OrderResult) => void;
}) {
  const { send, busy } = useOrder(p.marketId, onFilled);
  const basis = BigInt(p.costBasisMicro);
  const change = positionChange(p);
  const outcome = (
    <>
      <span className={OUTCOME[p.outcome].text}>{p.outcome.toUpperCase()}</span>{' '}
      <span className="text-muted">@ {p.marketLabel}</span>
    </>
  );
  return (
    <tr>
      {/* With the problem shown, its title has a line of its own, cut to the width the numbers leave. */}
      <Td className={showProblem ? 'w-full max-w-0' : undefined}>
        {showProblem ? (
          <>
            <Link
              href={marketPath({ number: p.problemNumber, slug: p.problemSlug }, p.marketSlug)}
              className="block truncate font-serif text-[15px] text-ink hover:underline"
              title={p.problemTitle}
            >
              {p.problemTitle}
            </Link>
            <span className="block">
              {outcome}
              {p.marketStatus !== 'open' && <Badge className="ml-2">{p.marketStatus}</Badge>}
            </span>
          </>
        ) : (
          outcome
        )}
      </Td>
      <Td numeric className="pl-6">
        {money(basis)}
      </Td>
      <Td numeric className="pl-6">
        {basis > 0n ? pct(Number(basis) / Number(p.sharesMicro), true) : '—'}
      </Td>
      <Td numeric className="pl-6">
        {money(p.sharesMicro)}
        {payoutMultiple(p) && <span className="ml-1 font-sans text-[11px] text-muted">{payoutMultiple(p)}</span>}
      </Td>
      <Td
        numeric
        className={`pl-6 ${pnlClass(change)}`}
        title={p.saleValueMicro === null ? NO_SALE_VALUE : `Selling it all now pays ${money(p.saleValueMicro)}`}
      >
        {change === null ? (
          <>
            —<FootnoteRef k="c" />
          </>
        ) : absolute ? (
          signedMoney(change)
        ) : (
          signedPctOf(change, basis)
        )}
      </Td>
      {/* Pinned to the right edge: on a phone the table scrolls, and "Sell" was out of sight (issue #48). */}
      <Td numeric className="sticky right-0 bg-bg pl-4 font-sans">
        {p.marketStatus === 'open' && (
          <SellDialog
            position={p}
            busy={busy}
            onSell={async (sharesMicro, maxCostMicro) => {
              const r = await send(p.outcome, sharesMicro, maxCostMicro);
              // A refusal shows in the dialog, which stays open.
              if (r.ok) onResult(r);
              return r;
            }}
          />
        )}
      </Td>
    </tr>
  );
}
