import type { OutcomeLabel, PositionJson } from '@/components/market-types';
import { money, pairs as pairsText } from '@/lib/format';
import { otherSide, redeemPays, type Held } from '@/lib/redeem';

/** What the signed-in account holds of one market, read from the page's positions. */
export function heldIn(positions: readonly PositionJson[], marketId: string): Held {
  const of = (outcome: OutcomeLabel) =>
    BigInt(positions.find((p) => p.marketId === marketId && p.outcome === outcome)?.sharesMicro ?? '0');
  return { yes: of('yes'), no: of('no') };
}

/**
 * What the trade box says before an order that closes pairs (#218), or `null` when it closes none. A buy of one side
 * closes the same number of the other side that the account holds: "This closes 10 of your YES and returns 10.00 $𝕚."
 * It returns exactly 1 credit a pair, whatever the price. A sell closes one only for an account that held a pair from
 * before pairs were redeemed on the spot.
 */
export function redeemSentence({
  pairsMicro,
  side,
  mode,
}: {
  pairsMicro: bigint;
  side: OutcomeLabel;
  mode: 'buy' | 'sell';
}): string | null {
  if (pairsMicro <= 0n) return null;
  const pairs = pairsText(pairsMicro);
  const returns = money(redeemPays(pairsMicro));
  return mode === 'buy'
    ? `This closes ${pairs} of your ${otherSide(side).toUpperCase()} and returns ${returns}.`
    : `This also closes ${pairs} of your YES and ${pairs} of your NO and returns ${returns}.`;
}

/** The sentence under the trade box's quote (#218). */
export function RedeemNote(props: { pairsMicro: bigint; side: OutcomeLabel; mode: 'buy' | 'sell' }) {
  const text = redeemSentence(props);
  return text ? <p className="mt-1 text-ink">{text}</p> : null;
}
