import { exactTime } from '@/components/ExactTime';
import type { MarketJson } from '@/components/market-types';
import { TitleText } from '@/components/TitleText';
import { feeText } from '@/lib/fee';
import { money } from '@/lib/format';
import { makerUi } from '@/lib/maker-ui';

/** The "Solved by" card for a market: its question, dates, liquidity and trading. */
export function MarketDetails({ m, picked, color }: { m: MarketJson; picked: boolean; color: string }) {
  const ui = makerUi(m.maker);
  return (
    <>
      <p className="flex items-baseline gap-2 font-serif text-[15px] leading-snug text-ink">
        <span aria-hidden="true" className="size-2.5 shrink-0 rounded-full" style={{ background: color }} />
        <TitleText title={m.question} />
      </p>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
        <dt className="text-muted">created</dt>
        <dd className="font-mono">{exactTime(m.createdAt)}</dd>
        <dt className="text-muted">due</dt>
        <dd className="font-mono">{exactTime(m.dueAt)}</dd>
        <dt className="text-muted">market maker</dt>
        <dd className="font-mono">{ui.label}</dd>
        {ui.sizeLabel && (
          <>
            <dt className="text-muted">{ui.sizeLabel}</dt>
            <dd className="font-mono">{money(BigInt(Math.round(m.b)), 0)}</dd>
          </>
        )}
        <dt className="text-muted">collateral</dt>
        <dd className="font-mono">{money(m.collateralMicro, 0)}</dd>
        <dt className="text-muted">creator’s fee share</dt>
        <dd className="font-mono">{feeText(m.creatorFeeShareBps)}</dd>
        <dt className="text-muted">trades</dt>
        <dd className="font-mono">{m.orderCount}</dd>
        <dt className="text-muted">volume</dt>
        <dd className="font-mono">{money(m.volumeMicro, 0)}</dd>
      </dl>
      <p className="mt-2 text-xs text-muted">{picked ? 'Click to unpick it.' : 'Click to trade it in the widget.'}</p>
    </>
  );
}

/** The same, read out to a screen reader. */
export function marketDetails(m: MarketJson, picked: boolean): string {
  const ui = makerUi(m.maker);
  return [
    m.question,
    `Created ${exactTime(m.createdAt)}, due ${exactTime(m.dueAt)}.`,
    `Market maker: ${ui.label}. ${ui.sizeLabel ? `${ui.sizeLabel[0].toUpperCase()}${ui.sizeLabel.slice(1)} = ${money(BigInt(Math.round(m.b)), 0)}, ` : ''}Collateral ${money(m.collateralMicro, 0)}; the creator’s share of the fees ${feeText(m.creatorFeeShareBps)}; ${m.orderCount} ${m.orderCount === 1 ? 'trade' : 'trades'}, volume ${money(m.volumeMicro, 0)}.`,
    picked ? 'Click to unpick it.' : 'Click to trade it in the widget below.',
  ].join('\n');
}
