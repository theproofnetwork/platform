import type { MarketJson } from '@/components/market-types';
import { Tip } from '@/components/ui';
import { cn } from '@/components/ui/cn';
import { money } from '@/lib/format';
import { makerUi } from '@/lib/maker-ui';
import { oddsText, pointsText, SAMPLE_BUY_UNITS } from '@/lib/market-depth';

/** The market's YES price now. */
function yesNow(m: MarketJson): number {
  return m.outcomes.find((o) => o.label === 'yes')?.price ?? 0.5;
}

/** Whether it still trades, so that "one share moves the odds" says something (an ended market sits at 0% or 100%). */
function trades(m: MarketJson): boolean {
  return m.status === 'open' || m.status === 'closed';
}

/**
 * What the hover says: what the collateral is for the market’s maker (`DepthModel.about`: for the LMSR its most
 * possible loss, and how that fixes `b`), and how far a small buy moves the odds from where they are now.
 */
export function depthHint(m: MarketJson): string {
  const model = makerUi(m.maker).depthModel;
  const base = model.about(m.b);
  if (!trades(m)) return base;
  const p = yesNow(m);
  const buy = model.priceAfterBuy(m.collateralMicro, SAMPLE_BUY_UNITS, p);
  return `${base} From ${oddsText(p)}, a buy of ${money(BigInt(SAMPLE_BUY_UNITS) * 1_000_000n, 0)} on Yes takes them to ${oddsText(buy)}.`;
}

/**
 * The market's depth (issue #386): its collateral, and how far one share moves the odds at the price it has now. A
 * block of its own, so that a book can be shown here later (#219). Of the market the page is on: the one picked, else
 * the next to close.
 */
export function Depth({ market, several, className }: { market: MarketJson; several: boolean; className?: string }) {
  // Only for a maker that has a depth to show (issue #408): another type brings its own block.
  const ui = makerUi(market.maker);
  if (!ui.depth) return null;
  const points = ui.depthModel.pointsPerShare(market.collateralMicro, yesNow(market));
  return (
    <section aria-labelledby="depth" className={cn('font-sans text-[13px]', className)}>
      <h2 id="depth" className="text-xs text-muted">
        Depth{several ? ` · ${market.label}` : ''}
      </h2>
      <Tip content={depthHint(market)} side="left">
        <p tabIndex={0} className="mt-0.5 w-fit text-subtle underline decoration-dotted underline-offset-2">
          Collateral <b className="font-medium text-ink tabular-nums">{money(market.collateralMicro, 0)}</b>
          {trades(market) && (
            <>
              {' '}
              · one share moves the odds <span className="tabular-nums">{pointsText(points)}</span> points
            </>
          )}
        </p>
      </Tip>
    </section>
  );
}
