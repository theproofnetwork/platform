import { Note } from '@/components/ui';
import { pct } from '@/lib/format';
import type { LargeTrade } from '@/lib/large-trade';

/**
 * The trading widget's warning before a large trade is placed (issue #93): the price each large move takes
 * its market from and to, and the share of the balance spent when that is over half. Nothing for an
 * ordinary trade, which places at once.
 */
export function LargeTradeWarning({
  id,
  trade,
  labelOf,
}: {
  id?: string;
  trade: LargeTrade | null;
  /** The market's name in the list of staged trades: its due date. */
  labelOf: (marketId: string) => string;
}) {
  if (!trade) return null;
  return (
    <Note id={id} ok={false} className="text-right">
      <span className="font-semibold">This is a large trade.</span>{' '}
      {trade.moves.map((m) => (
        <span key={m.marketId}>
          {labelOf(m.marketId)}: YES {pct(m.from)} → {pct(m.to)}, a move of {Math.round(Math.abs(m.to - m.from) * 100)}{' '}
          points.{' '}
        </span>
      ))}
      {trade.balanceShare !== null && <>It spends {pct(trade.balanceShare)} of your balance. </>}
      Press Bet anyway to place it, or change it first.
    </Note>
  );
}
