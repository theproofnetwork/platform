'use client';

import { Fine, Slider } from '@/components/ui';
import { money } from '@/lib/format';
import { makerUi } from '@/lib/maker-ui';
import { COLLATERAL_STEP_UNITS, depthSummary, SAMPLE_BUY_UNITS } from '@/lib/market-depth';
import { MICRO_PER_UNIT_NUMBER } from '@/lib/money';

/**
 * What the creator may put in, and the amount chosen (issue #386): the form's slider and the cost panel beside it
 * both read it, so it lives in `CreateLive`.
 */
export interface DepthChoice {
  /** The usual collateral, and the least. */
  minMicro: bigint;
  /** The most: the platform's limit, or what the creator holds if that is less. */
  maxMicro: bigint;
  /** What is chosen now, between the two. */
  valueMicro: bigint;
  /** The market maker a market opened now gets (the default setting, #408): what the form says about depth is its. */
  maker: string;
  onChange: (micro: bigint) => void;
}

const units = (micro: bigint) => Number(micro) / MICRO_PER_UNIT_NUMBER;

/** The slider's value in units as micro-units, exact at both ends. */
export function microOf(value: number, depth: Pick<DepthChoice, 'minMicro' | 'maxMicro'>): bigint {
  if (value <= units(depth.minMicro)) return depth.minMicro;
  if (value >= units(depth.maxMicro)) return depth.maxMicro;
  return BigInt(Math.round(value * MICRO_PER_UNIT_NUMBER));
}

/**
 * The collateral to put in the request: only when it is more than the usual one, so a creator who leaves the slider
 * alone asks as before (and a market that waits for a check takes the usual collateral as it is when it opens).
 */
export function collateralToAsk(depth: DepthChoice | undefined): bigint | undefined {
  return depth && depth.valueMicro > depth.minMicro ? depth.valueMicro : undefined;
}

/**
 * The slider for the market's collateral, with what it means: how far one share moves the odds at 50%, what a small
 * buy does, and that the creator puts all of it at risk.
 */
export function CollateralField({ depth, disabled }: { depth: DepthChoice; disabled: boolean }) {
  const { minMicro, maxMicro, valueMicro } = depth;
  // What it says about the odds is the maker's (issue #408): a type with no depth to describe says only what it costs.
  const ui = makerUi(depth.maker);
  const showDepth = ui.collateralDepth;
  const choosable = maxMicro > minMicro;
  const { share, buy } = depthSummary(ui.depthModel, valueMicro);
  return (
    <div className="mt-4">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[13px] text-muted">Collateral: how deep the market is</span>
        <b className="tabular-nums">{money(valueMicro, 0)}</b>
      </div>
      {choosable && (
        <>
          <Slider
            aria-label="Collateral"
            min={units(minMicro)}
            max={units(maxMicro)}
            step={COLLATERAL_STEP_UNITS}
            value={units(valueMicro)}
            onValueChange={(v) => depth.onChange(microOf(v, depth))}
            disabled={disabled}
            className="mt-1"
          />
          <div className="flex justify-between text-xs text-faint tabular-nums">
            <span>{money(minMicro, 0)}</span>
            <span>{money(maxMicro, 0)}</span>
          </div>
        </>
      )}
      {showDepth && (
        <>
          <p className="mt-2 text-[13px] text-subtle">
            One share moves the odds {share} at 50%. A buy of {money(BigInt(SAMPLE_BUY_UNITS) * 1_000_000n, 0)} takes
            them from 50% to {buy}.
          </p>
          <Fine>
            You put all of it at risk and get back what the market maker did not lose. If the winning side was at 90%
            when the market resolved, you lose {Math.round(ui.depthModel.lossShare(0.9) * 100)}% of it.
          </Fine>
        </>
      )}
      {!choosable && <Fine>Your balance covers only the usual collateral.</Fine>}
    </div>
  );
}
