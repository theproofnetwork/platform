import { TriangleAlert } from 'lucide-react';
import { Note } from '@/components/ui';
import { pct } from '@/lib/format';
import { movePoints, type LargeTrade } from '@/lib/large-trade';

/**
 * The warning before a large trade is placed (issue #93), under the button that places it: how far each
 * large move takes its market's price, and the share of the balance spent when that is over the limit. It
 * says so in words, not by colour alone, and is announced at once (`Note`'s `role="alert"`). The button,
 * relabelled `confirm`, is the confirm step: never a browser dialog. Nothing for an ordinary trade.
 */
export function LargeTradeWarning({
  id,
  trade,
  confirm,
  labelOf,
  className,
}: {
  id?: string;
  trade: LargeTrade | null;
  /** The button's label while the warning shows, e.g. "Trade anyway". */
  confirm: string;
  /** A market's name before its move, when the trade spans several (their due dates); none for one market. */
  labelOf?: (marketId: string) => string;
  className?: string;
}) {
  if (!trade) return null;
  return (
    <Note id={id} ok={false} className={className}>
      <span className="font-semibold">
        <TriangleAlert aria-hidden="true" className="mr-1 inline size-3.5 align-[-2px]" />
        Large trade.
      </span>{' '}
      {trade.moves.map((m) => (
        <span key={`${m.marketId}:${m.outcome}`}>
          {labelOf ? `${labelOf(m.marketId)}: ` : 'It moves '}
          {m.outcome.toUpperCase()} from {pct(m.from)} to {pct(m.to)}, {movePoints(m)} points.{' '}
        </span>
      ))}
      {trade.balanceShare !== null && <>It spends {pct(trade.balanceShare)} of your balance. </>}
      Press {confirm} to place it, or change it first.
    </Note>
  );
}
