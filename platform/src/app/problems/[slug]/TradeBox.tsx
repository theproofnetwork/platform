'use client';

import { SignInLink } from '@/components/SignInLink';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useOrder } from '@/components/orders';
import { sharesForStake, useQuote } from '@/components/quote';
import type { MarketJson } from '@/components/market-types';
import { OUTCOME } from '@/components/outcome';
import { Button, Fine, KeyValue, Note, Panel, SegmentedControl, Select } from '@/components/ui';
import { CURRENCY, day, money, payoutReturn, pct, withCurrency } from '@/lib/format';
import { formatMicro, MICRO_PER_UNIT, parseAmount } from '@/lib/money';
import { userPath } from '@/lib/paths';
import { stakeInput, stakeProblem } from '@/lib/stake';
import { submissionSummary, type SubmissionStatus } from '@/lib/submission-summary';

/** The stake the box opens with, unless the balance is smaller (`defaultStake`). */
const DEFAULT_STAKE_MICRO = 100n * MICRO_PER_UNIT;

/** 100, or the whole balance when that is less, cut to cents and written without a needless ".00". */
function defaultStake(cashMicro: bigint | null): string {
  const micro =
    cashMicro !== null && cashMicro < DEFAULT_STAKE_MICRO ? (cashMicro > 0n ? cashMicro : 0n) : DEFAULT_STAKE_MICRO;
  return formatMicro(micro).replace(/\.00$/, '');
}

/**
 * The trade box of a problem: pick one of its markets, then trade it. It opens
 * with none picked, unless the address names one: the picker is empty and the
 * box is there but disabled. With a single market there is nothing to pick,
 * and the box names it instead.
 */
export function TradeBox({
  markets,
  market,
  onSelect,
  ...rest
}: {
  /** Every market on the problem, the soonest due first. */
  markets: MarketJson[];
  /** The one picked; `null` until one is. */
  market: MarketJson | null;
  onSelect: (marketId: string) => void;
  /** The viewer's balance; `null` when signed out. */
  cashMicro: bigint | null;
  signedIn: boolean;
  onFilled: () => void;
}) {
  return (
    <Panel aria-label="Trade">
      {markets.length > 1 ? (
        <div className="mb-3">
          <Select
            aria-label="Market"
            value={market?.id ?? null}
            onValueChange={onSelect}
            placeholder="Pick a due date"
            options={markets.map((m) => ({
              value: m.id,
              label: <MarketOption market={m} />,
            }))}
          />
        </div>
      ) : (
        market && <div className="mb-3 text-center font-sans text-sm text-muted">{market.question}</div>
      )}
      {!market ? (
        // Nothing picked: the form as it will be, disabled, on a market it does not trade.
        <StakeForm market={markets[0]} disabled {...rest} />
      ) : market.pause ? (
        <div className="text-muted">
          <b className="text-ink">Paused by an admin</b>, no trading until it is resumed. Why: {market.pause.reason}
        </div>
      ) : market.status === 'open' ? (
        // Keyed by market: a new pick starts with a fresh stake and quote.
        <StakeForm key={market.id} market={market} {...rest} />
      ) : (
        <Verdict market={market} />
      )}
    </Panel>
  );
}

/** A market in the picker: its label, then its YES price or how it ended. */
function MarketOption({ market }: { market: MarketJson }) {
  const yes = market.outcomes.find((o) => o.label === 'yes') ?? market.outcomes[0];
  const status =
    market.status === 'resolved' && market.resolvedOutcome ? (
      <span className={OUTCOME[market.resolvedOutcome].text}>{market.resolvedOutcome.toUpperCase()} ✓</span>
    ) : market.status === 'voided' ? (
      <span className="text-muted">voided</span>
    ) : market.pause ? (
      <span className="text-muted">paused</span>
    ) : market.status === 'closed' ? (
      <span className="text-muted">closed</span>
    ) : (
      <span>
        {pct(yes.price)} <span className="text-xs text-muted">YES</span>
      </span>
    );
  return (
    <span className="flex items-baseline justify-between gap-3">
      <span>{market.label}</span>
      <span className="font-mono text-[13px]">{status}</span>
    </span>
  );
}

interface SubmissionJson {
  id: string;
  status: SubmissionStatus;
  sourceUrl: string | null;
}

/** The submissions that decide a market (`GET /markets/{id}/submissions`); `null` while loading or on failure. */
function useSubmissions(marketId: string): SubmissionJson[] | null {
  const [items, setItems] = useState<SubmissionJson[] | null>(null);
  useEffect(() => {
    let live = true;
    fetch(`/api/v1/markets/${marketId}/submissions?limit=200`, { credentials: 'omit' })
      .then((res) => (res.ok ? res.json() : null))
      .then((page: { items: SubmissionJson[] } | null) => live && setItems(page?.items ?? null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [marketId]);
  return items;
}

/** Where a market that no longer trades stands. */
function Verdict({ market }: { market: MarketJson }) {
  const submissions = useSubmissions(market.id);
  if (market.status === 'voided') {
    return (
      <div className="text-muted">
        <b className="text-ink">Voided by an admin</b>
        {market.voided && ` on ${day(market.voided.at)}`}: it ended without an outcome, and its traders were refunded.
        {market.voided && ` Why: ${market.voided.reason}`}
      </div>
    );
  }
  if (market.status === 'resolved') {
    const proof = market.solution && submissions?.find((s) => s.id === market.solution!.submissionId);
    return (
      <div>
        <b className={market.resolvedOutcome ? OUTCOME[market.resolvedOutcome].text : ''}>
          {market.resolvedOutcome?.toUpperCase()}
        </b>
        {market.resolvedAt && <span className="text-muted"> on {day(market.resolvedAt)}</span>}
        {market.solution ? (
          <>
            , proved by{' '}
            <Link href={userPath(market.solution.handle)} className="underline">
              @{market.solution.handle}
            </Link>
            {/* The proof itself: its file at the submitted commit, else the submission's record (issue #48, LD-05). */}
            {' ('}
            <a href={proof?.sourceUrl ?? `/api/v1/submissions/${market.solution.submissionId}`} className="underline">
              the proof
            </a>
            {', '}
            <a href={`/api/v1/submissions/${market.solution.submissionId}/evidence`} className="underline">
              evidence
            </a>
            ).
          </>
        ) : (
          ', no passing submission by the due date.'
        )}
      </div>
    );
  }
  return (
    <div className="text-muted">
      Past its due date: trading has stopped.{' '}
      {submissions ? submissionSummary(submissions.map((s) => s.status)) : 'Submissions are being verified.'}
    </div>
  );
}

/**
 * Ported from acceptodds. Buy YES or NO by stake: the viewer names what to
 * spend, never a share count, and sees what it pays if that outcome wins. It
 * only buys; selling is from the viewer's position. What it shows is what the
 * engine charges: the order is sent with the quote it showed as `maxCostMicro`.
 */
function StakeForm({
  market,
  cashMicro,
  signedIn,
  onFilled,
  disabled = false,
}: {
  market: MarketJson;
  cashMicro: bigint | null;
  signedIn: boolean;
  onFilled: () => void;
  /** No market picked yet: nothing is quoted, priced or sent. */
  disabled?: boolean;
}) {
  const [idx, setIdx] = useState(0);
  // Until the viewer types, the stake follows the balance, which drops with every fill.
  const [typed, setStake] = useState<string | null>(null);
  const stake = typed ?? defaultStake(cashMicro);
  const outcome = market.outcomes[idx];
  const look = OUTCOME[outcome.label];
  const label = outcome.label.toUpperCase();
  const parsed = parseAmount(stake);
  const problem = disabled ? null : stakeProblem(stake);
  const budget = problem === null && 'micro' in parsed ? parsed.micro : null;
  const { send, busy, note } = useOrder(market.id, onFilled);
  // The shares the stake buys on the board as last polled, rounded down. The
  // quote then prices them on the live board, and that quote bounds the order.
  const size = !disabled && budget && budget > 0n ? sharesForStake(market, idx, budget) : null;
  const signed = size && size > 0n ? size : null;
  const current = useQuote(market.id, outcome.label, signed, market.outcomes);
  const cost = current ? BigInt(current.costMicro) : null;
  const short = cashMicro !== null && cost !== null && cost > cashMicro;
  const payoutRet = current && cost !== null ? payoutReturn(BigInt(current.sharesMicro), cost) : null;

  return (
    <>
      <SegmentedControl
        aria-label="Outcome"
        className="mb-2"
        value={String(idx)}
        onValueChange={(v) => setIdx(Number(v))}
        disabled={disabled}
        options={market.outcomes.map((o, i) => ({
          value: String(i),
          label: disabled ? o.label.toUpperCase() : `${o.label.toUpperCase()} ${pct(o.price)}`,
          selectedClassName: OUTCOME[o.label].selected,
        }))}
      />
      {/* "stake 100 \$": the number is an input sized to what is typed, marked by a dashed underline. */}
      <div className="mx-auto my-4 w-fit">
        <label className="flex cursor-text items-baseline justify-center gap-2 text-2xl font-semibold text-muted">
          stake
          {/* "100 \$" reads as one amount: the symbol follows the number. */}
          <span className="flex items-baseline gap-2">
            <input
              inputMode="decimal"
              value={stake}
              onChange={(e) => setStake(stakeInput(e.target.value))}
              disabled={disabled}
              placeholder="0"
              aria-label={`stake in ${CURRENCY}`}
              // At least a little wider than one digit, so an empty field still shows its line.
              style={{ width: `${Math.max(stake.length + 0.5, 1.75)}ch` }}
              className="min-w-0 border-0 border-b-2 border-dashed border-rule-strong bg-transparent p-0 text-center font-mono text-4xl text-ink outline-none placeholder:text-faint hover:border-solid hover:border-ink focus:border-solid focus:border-ink disabled:border-dashed disabled:border-rule-strong disabled:opacity-50"
            />
            <span className="font-mono text-4xl text-ink">{CURRENCY}</span>
          </span>
        </label>
        {cashMicro !== null && (
          <div className={`mt-3 text-center text-sm font-bold ${short ? 'text-down' : 'text-faint'}`}>
            out of <span className="font-mono">{money(cashMicro)}</span> balance
          </div>
        )}
      </div>

      {cost !== null && current && (
        <>
          <KeyValue label={`Payout if ${label}`}>
            <b>
              {money(BigInt(current.sharesMicro))}
              {payoutRet && <span className="ml-1.5 font-normal text-muted">({payoutRet})</span>}
            </b>
          </KeyValue>
          <KeyValue label="Price">
            <span>
              {pct(current.priceBefore, true)} → {pct(current.priceAfter, true)}
            </span>
          </KeyValue>
        </>
      )}
      {/* Said only once the viewer has typed: the stake they opened with is never wrong. */}
      {problem !== null && typed !== null && <Note ok={false}>{problem}</Note>}
      {short && (
        <Note ok={false}>
          Not enough money: this costs {money(cost!)} and you have {money(cashMicro!)}.
        </Note>
      )}

      {!signedIn ? (
        <Button asChild>
          <SignInLink>Sign in to trade</SignInLink>
        </Button>
      ) : (
        <Button
          className={look.strong}
          disabled={disabled || !current || busy || short}
          onClick={() => current && signed !== null && send(outcome.label, signed.toString(), current.costMicro)}
        >
          {busy
            ? '…'
            : disabled
              ? `Stake ${withCurrency(stake)} on ${label}`
              : `Stake ${cost !== null ? money(cost) : CURRENCY} on ${label} @ ${market.label}`}
        </Button>
      )}
      {cost !== null && signedIn && <Fine as="div">Refused if the price moves against you before it fills.</Fine>}
      {note && (
        <Note ok={note.ok}>
          {note.text}
          {note.code === 'unauthorized' && (
            <>
              {' '}
              <SignInLink className="underline">Sign in again</SignInLink>
            </>
          )}
        </Note>
      )}
    </>
  );
}
