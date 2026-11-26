'use client';

import { useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { track } from '@/lib/track';
import type { MarketJson, OutcomeLabel } from '@/components/market-types';
import { DueIn } from '@/components/DueIn';
import { OnboardAgent } from '@/components/OnboardAgent';
import { OUTCOME } from '@/components/outcome';
import { sharesForStake } from '@/components/quote';
import {
  Button,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Fine,
  KeyValue,
  Panel,
  RuledList,
  Table,
  TableBody,
  Td,
  Th,
} from '@/components/ui';
import { AGENT_GUIDE_PATH } from '@/lib/agent-prompt';
import { EXPLORED_COOKIE } from '@/lib/tutorial';
import { CURRENCY, money, payoutReturn, pct } from '@/lib/format';
import { prices } from '@/lib/lmsr';
import { formatMicro, microToUnits, unitsToMicro } from '@/lib/money';

/** Hanson (2007), the market maker's source. */
const LMSR_PAPER = 'https://mason.gmu.edu/~rhanson/mktscore.pdf';

/** The stake the illustrations price. Only the stake is an example: what it pays is the market's own quote. */
const EXAMPLE_STAKE = unitsToMicro(100);

const STEP_TITLE = 'font-serif text-2xl font-normal text-ink';

/** The `narrow` variant's width (globals.css): a phone, where nobody runs a coding agent. */
const NARROW = '(max-width: 720px)';

function useNarrow(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(NARROW);
      query.addEventListener('change', onChange);
      return () => query.removeEventListener('change', onChange);
    },
    () => window.matchMedia(NARROW).matches,
    () => false,
  );
}

/** One side of the example market, and the example stake's trade on it, priced by the engine's own maths. */
type Side = {
  label: OutcomeLabel;
  price: number;
  /** The shares the stake buys, which is also the payout: each pays one unit of the currency if its outcome happens. */
  payoutMicro: bigint;
  /** The side's price once the stake is bought. */
  priceAfter: number;
};

type Example = { market: MarketJson; yes: Side; no: Side };

function exampleOf(market?: MarketJson): Example | null {
  if (!market || market.status !== 'open') return null;
  const q = market.outcomes.map((o) => Number(o.sharesMicro));
  const side = (label: OutcomeLabel): Side | null => {
    const i = market.outcomes.findIndex((o) => o.label === label);
    if (i < 0) return null;
    const payoutMicro = sharesForStake(market, i, EXAMPLE_STAKE);
    const after = q.slice();
    after[i] += Number(payoutMicro);
    return { label, price: market.outcomes[i].price, payoutMicro, priceAfter: prices(after, market.b)[i] };
  };
  const yes = side('yes');
  const no = side('no');
  return yes && no ? { market, yes, no } : null;
}

type Step = { title: string; art: ReactNode; body: ReactNode; fine?: ReactNode };

/**
 * After acceptodds' tutorial (itself after Polymarket's): pick a market, place
 * a trade, cash out; then, optionally, an AI agent instead, with one more
 * screen that copies its prompt. The illustrations are drawn from one real
 * open market; without one, the steps are text alone.
 */
function steps(example: Example | null, startingBalance: string, signedIn: boolean): Step[] {
  return [
    {
      title: 'Pick a market',
      art: example && <ListSketch example={example} />,
      body: (
        <>
          Each market asks whether a theorem will be formally proved in Lean by its due date. Buy{' '}
          <b className={OUTCOME.yes.text}>YES</b> or <b className={OUTCOME.no.text}>NO</b> depending on your prediction.
          Odds shift in real time as other traders weigh in.
        </>
      ),
      fine: (
        <>
          Odds are set by Hanson’s logarithmic market scoring rule: see{' '}
          <a href={LMSR_PAPER} target="_blank" rel="noopener noreferrer" className="underline">
            the paper
          </a>
          .
        </>
      ),
    },
    {
      title: 'Place a trade',
      art: example && <TradeBoxSketch example={example} />,
      body: (
        <>
          {signedIn ? 'Every account starts with' : 'Sign up with your institutional email and get'}{' '}
          <span className="font-mono whitespace-nowrap text-ink">
            {CURRENCY}
            {startingBalance}
          </span>
          {signedIn ? '. Choose a side and a stake, and you’re trading.' : ', then you’re ready to trade.'}
        </>
      ),
      fine: <>{CURRENCY} is play money, with no cash value. Trading needs an email at a research institution.</>,
    },
    {
      title: 'Cash out',
      art: example && <PositionSketch example={example} />,
      body: (
        <>
          Sell your shares at any time, or wait for the verdict: if a proof submitted by the due date passes the
          verifier, each YES share pays {money(1_000_000n, 0)}; otherwise each NO share does.{' '}
          {signedIn
            ? 'Pick a market and place your first trade.'
            : 'Create an account and place your first trade in minutes.'}
        </>
      ),
    },
    {
      title: 'Onboard your agent',
      art: <AgentSketch />,
      body: (
        <>
          Put your AI agent’s judgement, steered by you, to work on the markets.{' '}
          {signedIn
            ? 'Paste a prompt into your agent, and it trades for you.'
            : 'Paste a prompt into your agent: it signs in with a code we email you.'}
        </>
      ),
    },
  ];
}

/** The screen after the last step, reached only by "Onboard my agent". Unnumbered: a detour, not a step. */
function agentPromptStep(): Step {
  return {
    title: 'Paste the prompt into your agent',
    art: <AgentSketch />,
    body: (
      <>
        Paste it into <b className="font-semibold text-ink">Claude Code</b>,{' '}
        <b className="font-semibold text-ink">Codex</b> or any AI agent.
      </>
    ),
  };
}

/**
 * `[getting started]` on the home page: the tutorial's steps in a dialog (a
 * bottom sheet on a phone), each with one button; the arrow keys step through.
 * With `agentOnly` it is `[onboard your agent]` instead, and opens straight
 * on the agent's prompt, one screen with no way back to the tutorial. Finishing
 * the tutorial ("Explore yourself" or "Onboard my agent"; on a phone, which
 * leaves out the agent's card, "Start trading") switches to that for good,
 * remembered in {@link EXPLORED_COOKIE}, which the home page reads.
 */
export function GettingStarted({
  example: market,
  startingBalanceMicro,
  signedIn,
  agentOnly: agentOnlyInitially = false,
}: {
  example?: MarketJson;
  startingBalanceMicro: string;
  signedIn: boolean;
  agentOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [chosenStep, setStep] = useState(0);
  const [agentOnly, setAgentOnly] = useState(agentOnlyInitially);
  // The tutorial was finished while the dialog is open: switch to `agentOnly` as it closes.
  const done = useRef(false);
  const content = useRef<HTMLDialogElement>(null);
  const narrow = useNarrow();
  const example = exampleOf(market);
  const allSteps = steps(example, microToUnits(BigInt(startingBalanceMicro)).toLocaleString('en'), signedIn);
  // The agent's card, except in the tutorial on a phone.
  const withAgent = agentOnly || !narrow;
  const tour = withAgent ? allSteps : allSteps.slice(0, -1);
  const last = tour.length - 1;
  const all = withAgent ? [...tour, agentPromptStep()] : tour;
  // Where the dialog opens, and the first step it can go back to: with `agentOnly`, straight to the prompt.
  const first = agentOnly ? all.length - 1 : 0;

  /**
   * The tutorial is done: the link is `[onboard your agent]` from now on. While the dialog stays open on the
   * agent's prompt only the cookie is set, and the link switches as it closes; {@link explored} switches it now.
   */
  function finished() {
    document.cookie = `${EXPLORED_COOKIE}=1; path=/; max-age=31536000; samesite=lax`;
    done.current = true;
  }

  function explored() {
    track('tutorial_finished', { target: 'explore' });
    finished();
    setAgentOnly(true);
  }
  // Clamped: the window can narrow to a phone's while the dialog is open, leaving out the agent's screens.
  const step = Math.min(chosenStep, all.length - 1);
  const current = all[step];
  // The agent's prompt: its own size, not the tour's, which would leave a gap above the prompt.
  const detour = step > last;

  function go(next: number) {
    // Counted from 1; the agent's prompt is the step after the tour's last.
    if (next > step) track('tutorial_step', { step: next + 1 });
    setStep(next);
    content.current?.scrollTo({ top: 0 });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (!value && done.current) setAgentOnly(true);
        if (value) {
          track('tutorial_opened', { target: agentOnly ? 'agent' : 'tour', signedIn });
          setStep(first);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="link" className="font-sans text-base font-semibold text-ink">
          {agentOnly ? '[onboard your agent]' : '[getting started]'}
        </Button>
      </DialogTrigger>
      <DialogContent
        ref={content}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          if (event.key === 'ArrowRight' && step < last) go(step + 1);
          else if (event.key === 'ArrowLeft' && step > first) go(step - 1);
        }}
      >
        {/* The row is kept on the first step, so the illustration does not jump between steps. */}
        <div className="flex min-h-7 items-center">
          {step > first && (
            <Button variant="ghost" size="sm" className="-ml-2" onClick={() => go(step - 1)}>
              ← Back
            </Button>
          )}
        </div>
        {/* Always there, empty without an example market, so the text below never moves. */}
        <Art>{current.art}</Art>
        {/* Every tour step's text in one grid cell, the others invisible, so the dialog is as tall as the longest
            and never changes size between steps. */}
        <div className="mt-4 grid">
          {all.map((s, i) => {
            if (detour ? i !== step : i > last) return null;
            const title = (
              <>
                {i <= last && !agentOnly && `${i + 1}. `}
                {s.title}
              </>
            );
            return (
              <div key={s.title} className={cn('[grid-area:1/1]', i !== step && 'invisible')} aria-hidden={i !== step}>
                {i === step ? (
                  <DialogTitle className={STEP_TITLE}>{title}</DialogTitle>
                ) : (
                  <p className={STEP_TITLE}>{title}</p>
                )}
                <p className="mt-3 font-serif text-base leading-relaxed text-subtle">{s.body}</p>
                {s.fine && <Fine className="mt-4 text-muted">{s.fine}</Fine>}
              </div>
            );
          })}
        </div>
        {/* Tall enough for the last step's two buttons on every step, so the dialog keeps its size. */}
        <div className={cn('mt-6', !detour && 'min-h-[4.25rem]')}>
          {detour ? (
            <OnboardAgent signedIn={signedIn} className="mt-0" />
          ) : step < last ? (
            <Button className="mt-0" data-autofocus onClick={() => go(step + 1)}>
              Next
            </Button>
          ) : !withAgent ? (
            <DialogClose asChild>
              <Button className="mt-0" onClick={explored}>
                Start trading
              </Button>
            </DialogClose>
          ) : (
            <>
              <Button
                className="mt-0"
                onClick={() => {
                  track('tutorial_finished', { target: 'agent' });
                  finished();
                  go(last + 1);
                }}
              >
                Onboard my agent
              </Button>
              {/* The second choice: close the tutorial and look around. */}
              <DialogClose asChild>
                <Button variant="ghost" size="block" className="mt-1" onClick={explored}>
                  Explore yourself
                </Button>
              </DialogClose>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A step's illustration, faded towards the top, as if it rose out of the page. */
function Art({ children }: { children: ReactNode }) {
  return (
    <div
      className="pointer-events-none relative flex h-60 items-center justify-center select-none [mask-image:linear-gradient(to_top,black_45%,transparent)]"
      aria-hidden="true"
      inert
    >
      {children}
    </div>
  );
}

/** Shown at the size the illustrations are set in, and never wider than the dialog. */
const SKETCH = 'w-80 max-w-full shadow-lg';

/** The home list, as its rows look: the market between two blank rows, with its odds. */
function ListSketch({ example }: { example: Example }) {
  const { market, yes } = example;
  const blank = (
    <li className="flex items-center gap-3 py-2.5">
      <span className="flex-1 space-y-1.5">
        <span className="block h-2.5 w-11/12 bg-rule-soft" />
        <span className="block h-2 w-1/2 bg-rule-soft" />
      </span>
      <span className="block h-2.5 w-8 bg-rule-soft" />
    </li>
  );
  return (
    <div className={cn(SKETCH, '-rotate-2 border border-frame bg-card px-3')}>
      <RuledList className="border-y-0">
        {blank}
        <li className="flex items-center gap-3 py-2">
          <span className="min-w-0 flex-1 leading-[1.35]">
            <span className="line-clamp-2 font-serif text-sm">{market.problem.title}</span>
            <span className="block truncate font-sans text-xs text-muted">
              <DueIn at={market.dueAt} />
            </span>
          </span>
          <span className="shrink-0 font-mono text-sm">
            {pct(yes.price)}
            <span className="ml-1 font-sans text-[10px] text-muted">YES</span>
          </span>
        </li>
        {blank}
      </RuledList>
    </div>
  );
}

/** The trade box with the example stake on YES: its segments, stake line, quote and button. */
function TradeBoxSketch({ example }: { example: Example }) {
  const { yes, no } = example;
  const ret = payoutReturn(yes.payoutMicro, EXAMPLE_STAKE);
  return (
    <Panel className={cn(SKETCH, 'rotate-1')}>
      <div className="mb-2 flex gap-1.5">
        {[yes, no].map((side) => (
          <span
            key={side.label}
            className={cn(
              'flex-1 border px-1 py-[5px] text-center leading-[normal]',
              side === yes ? `border-up text-white ${OUTCOME.yes.strong}` : 'border-rule bg-white',
            )}
          >
            {side.label.toUpperCase()} {pct(side.price)}
          </span>
        ))}
      </div>
      <div className="my-3 flex items-baseline justify-center gap-2 text-xl font-semibold text-muted">
        stake
        <span className="-mr-2 font-mono text-3xl text-accent">{CURRENCY}</span>
        <span className="border-b-2 border-dashed border-rule-strong font-mono text-3xl text-accent">
          {formatMicro(EXAMPLE_STAKE, 0)}
        </span>
      </div>
      <KeyValue label="Payout if YES">
        <b>
          {money(yes.payoutMicro)}
          {ret && <span className="ml-1.5 font-normal text-muted">({ret})</span>}
        </b>
      </KeyValue>
      <KeyValue label="Price">
        <span>
          {pct(yes.price, true)} → {pct(yes.priceAfter, true)}
        </span>
      </KeyValue>
      <Button asChild className={OUTCOME.yes.strong}>
        <span>Stake {money(EXAMPLE_STAKE)} on YES</span>
      </Button>
    </Panel>
  );
}

/** The step-2 trade as the positions table shows it, with its Sell button. */
function PositionSketch({ example }: { example: Example }) {
  const { market, yes } = example;
  // What the position returns if YES wins: the payout against the stake. Never a mark.
  const gain = yes.payoutMicro - EXAMPLE_STAKE;
  const gainPct = Math.round((Number(gain < 0n ? -gain : gain) / Number(EXAMPLE_STAKE)) * 100);
  return (
    <div className="w-[22rem] max-w-full border border-frame bg-card px-3 pt-2 pb-6 shadow-lg">
      <span className="line-clamp-1 font-serif text-sm">{market.problem.title}</span>
      <Table className="text-[13px]">
        <thead>
          <tr>
            <Th>Outcome</Th>
            <Th numeric>Staked</Th>
            <Th numeric>Payout</Th>
            <Th numeric>Return</Th>
            <Th />
          </tr>
        </thead>
        <TableBody>
          <tr>
            <Td className={OUTCOME.yes.text}>YES</Td>
            <Td numeric>{money(EXAMPLE_STAKE)}</Td>
            <Td numeric className="font-bold text-up">
              {money(yes.payoutMicro)}
            </Td>
            <Td numeric className={gain < 0n ? 'text-down' : 'text-up'}>
              {gain < 0n ? '−' : '+'}
              {gainPct}%
            </Td>
            <Td className="text-right">
              <Button asChild variant="link">
                <span>Sell</span>
              </Button>
            </Td>
          </tr>
        </TableBody>
      </Table>
    </div>
  );
}

/** The prompt pasted into an agent in a terminal, and the agent starting to sign in through the browser. */
function AgentSketch() {
  return (
    <div className={cn(SKETCH, '-rotate-1 overflow-hidden rounded-md bg-ink font-mono text-[11px] leading-relaxed')}>
      <div className="flex items-center gap-1.5 border-b border-white/10 px-3 py-1.5">
        {[0, 1, 2].map((i) => (
          <span key={i} className="size-2 rounded-full bg-white/25" />
        ))}
        <span className="ml-2 text-white/40">~ agent</span>
      </div>
      <div className="px-3 pt-2 pb-3 text-white/80">
        <p>
          <span className="text-white/50">&gt;</span> Follow {AGENT_GUIDE_PATH} and sign in or create an account.
          <span className="inline-block h-3 w-1.5 translate-y-0.5 bg-white/80" />
        </p>
        <p className="mt-2 text-white/50">
          <span className="text-green-400">●</span> Read {AGENT_GUIDE_PATH}
        </p>
        <p>
          <span className="text-green-400">●</span> I opened a sign-in page in your browser. Approve it there; if it
          asks for a code, it is K7Q-2MX.
        </p>
      </div>
    </div>
  );
}
