import { tradeFeeMicro } from './fee';
import { costToTrade } from './lmsr';
import { sharesBetween } from './lmsr-curve';
import { cashAt, leanOf, TICKS_PER_CREDIT } from './matching';
import { costToMicro } from './money';
import { heldAfter, otherSide, redeemedBy, type Side } from './redeem';
import { fitTicket, type TimelinePreview, type TimelineSnapshot } from './timeline-ticket';

type Input =
  | { kind: 'belief'; belief: number; cap?: bigint }
  | { kind: 'limit'; outcome: Side; side: 'buy' | 'sell'; size: bigint; limit: number };

const MAX_SHARES = BigInt(Number.MAX_SAFE_INTEGER);

/** Estimate against the same anonymous, whole-cent depth displayed in Book. The release quote uses exact levels and time priority. */
export function estimateTimeline(snapshot: TimelineSnapshot, input: Input): TimelinePreview & { crossesOwn: boolean } {
  const { book, marketPrice, b, outstanding, feeBps } = snapshot;
  const balance = snapshot.balanceMicro === null ? null : BigInt(snapshot.balanceMicro);
  const held = { yes: BigInt(snapshot.held?.yes ?? 0), no: BigInt(snapshot.held?.no ?? 0) };
  const free = { yes: BigInt(snapshot.free?.yes ?? 0), no: BigInt(snapshot.free?.no ?? 0) };
  const side = input.kind === 'limit' ? input.side : 'buy';
  const sign = side === 'buy' ? 1n : -1n;
  let outcome: Side = input.kind === 'limit' ? input.outcome : input.belief >= marketPrice ? 'yes' : 'no';

  function bookPrice(size: bigint, limit: number) {
    const levels = leanOf(outcome, side) === 'bid' ? book!.asks : book!.bids;
    let remaining = size;
    let cash = 0n;
    let ranOut = true;
    let crossesOwn = false;
    for (const row of levels) {
      const price = outcome === 'yes' ? row.level : TICKS_PER_CREDIT - row.level;
      if (remaining === 0n || (side === 'buy' ? price > limit : price < limit)) {
        ranOut = false;
        break;
      }
      const depth = BigInt(row.makerMicro) + BigInt(row.othersMicro);
      const used = depth < remaining ? depth : remaining;
      cash += cashAt(price, used);
      remaining -= used;
      if (remaining > 0n && BigInt(row.ownMicro) > 0n) {
        crossesOwn = true;
        break;
      }
    }
    return { filled: size - remaining, cost: sign * cash, ranOut: ranOut && remaining > 0n, crossesOwn };
  }

  let limit = input.kind === 'limit' ? input.limit : 0;
  let wanted = input.kind === 'limit' ? input.size : 0n;
  const limitedBy: TimelinePreview['limitedBy'] = [];
  if (input.kind === 'belief') {
    if (book) {
      for (const candidate of [outcome, otherSide(outcome)]) {
        outcome = candidate;
        const probability = outcome === 'yes' ? input.belief : 1 - input.belief;
        limit = Math.floor(probability * TICKS_PER_CREDIT + 1e-10);
        const plan = bookPrice(MAX_SHARES, limit);
        if (!plan.filled) continue;
        wanted = plan.filled;
        if (plan.ranOut) limitedBy.push('depth');
        break;
      }
    } else {
      const estimate = sharesBetween(marketPrice, input.belief, outcome, b);
      wanted = BigInt(Math.floor(Math.max(0, Math.min(Number(MAX_SHARES), estimate))));
    }
  }

  const q = [Number(outstanding.yes), Number(outstanding.no)];
  function price(size: bigint) {
    const fill = book
      ? bookPrice(size, limit)
      : {
          filled: size,
          cost: costToMicro(costToTrade(q, outcome === 'yes' ? 0 : 1, Number(sign * size), b)),
          crossesOwn: false,
        };
    const resting = input.kind === 'limit' ? size - fill.filled : 0n;
    const fee = tradeFeeMicro(fill.filled, fill.cost, feeBps);
    const escrow = side === 'buy' && resting > 0n ? cashAt(limit, resting) : 0n;
    const unlocked = side === 'sell' ? { ...free, [outcome]: free[outcome] - resting } : free;
    const pairs = fill.filled > 0n ? redeemedBy(unlocked, outcome, sign * fill.filled) : 0n;
    return { ...fill, resting, fee, escrow, pairs, total: fill.cost + fee };
  }

  let priced = price(wanted);
  if (input.kind === 'belief' && wanted > 0n) {
    const { cap } = input;
    if (cap !== undefined && priced.total > cap) limitedBy.push('cap');
    if (balance !== null && priced.total - priced.pairs > balance) limitedBy.push('balance');
    if (limitedBy.includes('cap') || limitedBy.includes('balance')) {
      wanted = fitTicket(wanted, (size) => {
        const trial = price(size);
        return (cap === undefined || trial.total <= cap) && (balance === null || trial.total - trial.pairs <= balance);
      });
      priced = price(wanted);
    }
  }

  const blocked =
    side === 'sell' && snapshot.free && wanted > free[outcome]
      ? 'shares'
      : balance !== null && priced.total + priced.escrow - priced.pairs > balance
        ? 'balance'
        : null;
  const after = heldAfter(held, outcome, sign * priced.filled);
  return {
    outcome,
    side,
    limitedBy,
    blocked,
    crossesOwn: priced.crossesOwn,
    sharesMicro: wanted.toString(),
    filledMicro: priced.filled.toString(),
    restingMicro: priced.resting.toString(),
    costMicro: priced.cost.toString(),
    feeMicro: priced.fee.toString(),
    escrowMicro: priced.escrow.toString(),
    redeemedPairsMicro: priced.pairs.toString(),
    positionAfter: snapshot.held
      ? { yes: (after.yes - priced.pairs).toString(), no: (after.no - priced.pairs).toString() }
      : null,
  };
}
