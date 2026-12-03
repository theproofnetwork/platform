'use client';

import { useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { track } from '@/lib/track';
import type { MarketJson } from '@/components/market-types';
import { OnboardAgent, prepareAgentPrompt, type PreparedPrompt } from '@/components/OnboardAgent';
import { OUTCOME } from '@/components/outcome';
import { Button, cn, Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui';
import { AGENT_GUIDE_PATH } from '@/lib/agent-prompt';
import { EXPLORED_COOKIE, TOUR_VARIANT, elapsedSeconds, type TourArm, type TourStep } from '@/lib/tutorial';
import { pct } from '@/lib/format';
import './onboarding.css';

/** The market the sketches are drawn from: the busiest open one, else {@link FALLBACK}. */
type Example = { number?: number; title: string; price: number };

/** What the sketches show when no market is open: a well-known open problem at a plausible price. */
const FALLBACK: Example = { title: 'Twin prime conjecture', price: 0.62 };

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

function exampleOf(market?: MarketJson): Example {
  const yes = market?.status === 'open' ? market.outcomes.find((o) => o.label === 'yes') : undefined;
  // A price near 0 or 1 tells no story of odds moving: the sketches use the fallback instead.
  if (!market || !yes || yes.price < 0.2 || yes.price > 0.8) return FALLBACK;
  return { number: market.problem.number, title: market.problem.title, price: yes.price };
}

type Step = { key: TourStep; title: string; art: ReactNode; body: ReactNode };

/**
 * The four things to know (issue #67): markets on math problems, a proof closes one, anyone opens one, and an
 * agent can do it for you. One sentence each; the animated sketch carries the rest.
 */
function steps(example: Example, signedIn: boolean): Step[] {
  return [
    {
      key: 'markets',
      title: 'Markets on math problems',
      art: <MarketSketch example={example} />,
      body: (
        <>
          Will this theorem be proven in Lean by the due date? Buy <b className={OUTCOME.yes.text}>YES</b> or{' '}
          <b className={OUTCOME.no.text}>NO</b>.
        </>
      ),
    },
    {
      key: 'proof',
      title: 'A proof closes the market',
      art: <ProofSketch example={example} />,
      body: <>Anyone can submit a proof. If Lean accepts it, the market resolves YES.</>,
    },
    {
      key: 'create',
      title: 'Anyone can open a market',
      art: <CreateSketch />,
      body: <>Pick a Lean statement and a due date, and trading starts.</>,
    },
    {
      key: 'agent',
      title: 'Onboard your agent',
      art: <AgentSketch example={example} />,
      body: (
        <>
          {signedIn
            ? 'Paste one prompt into your AI agent and it trades for you.'
            : 'Paste one prompt into your AI agent: it signs you in and trades for you.'}
        </>
      ),
    },
  ];
}

/** The screen after the last step, reached only by "Onboard my agent". Unnumbered: a detour, not a step. */
function agentPromptStep(example: Example): Step {
  return {
    key: 'prompt',
    title: 'Paste the prompt into your agent',
    art: <AgentSketch example={example} />,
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
  signedIn,
  agentOnly: agentOnlyInitially = false,
  button = false,
}: {
  example?: MarketJson;
  signedIn: boolean;
  agentOnly?: boolean;
  /** The kit's standard button instead of the bracketed link: where it stands alone in a box (#78). */
  button?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [chosenStep, setStep] = useState(0);
  const [agentOnly, setAgentOnly] = useState(agentOnlyInitially);
  // The prompt the click onto the agent's screen made and copied (#78), shown there instead of a new one.
  const [prepared, setPrepared] = useState<PreparedPrompt>();
  // The tutorial was finished while the dialog is open: switch to `agentOnly` as it closes.
  const done = useRef(false);
  const content = useRef<HTMLDialogElement>(null);
  const narrow = useNarrow();
  const example = exampleOf(market);
  const allSteps = steps(example, signedIn);
  // The agent's card, except in the tutorial on a phone.
  const withAgent = agentOnly || !narrow;
  const tour = withAgent ? allSteps : allSteps.slice(0, -1);
  const last = tour.length - 1;
  const all = withAgent ? [...tour, agentPromptStep(example)] : tour;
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

  // For the events: when the dialog opened, the furthest step reached, and whether the prompt was copied.
  const openedAt = useRef(0);
  const reached = useRef(0);
  const copied = useRef(false);
  const seconds = () => elapsedSeconds(openedAt.current, Date.now());

  function explored() {
    track('tutorial_finished', { variant: TOUR_VARIANT, target: 'explore', seconds: seconds(), signedIn });
    finished();
    setAgentOnly(true);
  }
  // Clamped: the window can narrow to a phone's while the dialog is open, leaving out the agent's screens.
  const step = Math.min(chosenStep, all.length - 1);
  const current = all[step];
  // The agent's prompt: its own size, not the tour's, which would leave a gap above the prompt.
  const detour = step > last;

  /** The first time a step is reached in this opening: counted from 1, the prompt being the step after the last. */
  function reach(next: number) {
    if (next <= reached.current && openedAt.current !== 0) return;
    reached.current = next;
    track('tutorial_step', { variant: TOUR_VARIANT, step: next + 1, target: all[next].key, signedIn });
  }

  function go(next: number) {
    if (next > step) reach(next);
    else track('tutorial_back', { variant: TOUR_VARIANT, step: next + 1, target: all[next].key });
    setStep(next);
    content.current?.scrollTo({ top: 0 });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (value) {
          track('tutorial_opened', { variant: TOUR_VARIANT, target: agentOnly ? 'agent' : 'tour', signedIn });
          openedAt.current = 0;
          copied.current = false;
          reach(first);
          openedAt.current = Date.now();
          setStep(first);
          return;
        }
        // Closed without finishing (× , Escape, the backdrop), or on the agent's prompt: where, after how long,
        // and (`on`) whether the prompt was copied. "Explore yourself" and "Start trading" are tutorial_finished.
        if (!done.current || detour)
          track('tutorial_closed', {
            variant: TOUR_VARIANT,
            step: step + 1,
            target: current.key,
            seconds: seconds(),
            on: copied.current,
            signedIn,
          });
        if (done.current) setAgentOnly(true);
        // A copy still waiting for the sign-in code stops: it would land after the box is gone (#78's review).
        prepared?.cancel();
      }}
    >
      <DialogTrigger asChild onClick={() => setPrepared(agentOnly ? prepareAgentPrompt(signedIn) : undefined)}>
        {button ? (
          <Button size="md">{agentOnly ? 'Onboard your agent' : 'Getting started'}</Button>
        ) : (
          <Button variant="link" className="font-sans text-base font-semibold text-ink">
            {agentOnly ? '[onboard your agent]' : '[getting started]'}
          </Button>
        )}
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
        {/* Keyed by step, so each sketch's animation starts from its beginning. */}
        <Art key={step}>{current.art}</Art>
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
              </div>
            );
          })}
        </div>
        {/* Tall enough for the last step's two buttons on every step, so the dialog keeps its size. */}
        <div className={cn('mt-6', !detour && 'min-h-[4.25rem]')}>
          {detour ? (
            <OnboardAgent
              signedIn={signedIn}
              source={agentOnly ? 'agent_link' : 'tour'}
              onCopied={() => (copied.current = true)}
              prepared={prepared}
              className="mt-0"
            />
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
                  track('tutorial_finished', { variant: TOUR_VARIANT, target: 'agent', seconds: seconds(), signedIn });
                  finished();
                  setPrepared(prepareAgentPrompt(signedIn));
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

/** A step's animated illustration, at a fixed height so the text below never moves. */
function Art({ children }: { children: ReactNode }) {
  return (
    <div
      className="ob pointer-events-none relative flex h-56 items-center justify-center select-none"
      aria-hidden="true"
      inert
    >
      {children}
    </div>
  );
}

const CARD = 'w-80 max-w-full border border-frame bg-card shadow-lg';
const LABEL = 'font-sans text-[10px] tracking-wide text-muted uppercase';

/** The problem's number and title, as a home-page row starts. */
function ProblemLine({ example, className }: { example: Example; className?: string }) {
  return (
    <p className={cn('flex items-baseline gap-2 font-serif text-sm', className)}>
      {example.number !== undefined && <span className="font-mono text-xs text-muted">P{example.number}</span>}
      <span className="truncate">{example.title}</span>
    </p>
  );
}

/** 1. A market: the price line draws itself, the YES price climbs, and YES is tapped. */
function MarketSketch({ example }: { example: Example }) {
  // The odometer's three prices, the last the market's own.
  const end = Math.round(example.price * 100);
  const ticks = [Math.max(end - 14, 3), Math.max(end - 7, 4), end];
  return (
    <div className={cn(CARD, '-rotate-1 px-4 pt-3 pb-4')}>
      <ProblemLine example={example} />
      <p className="font-sans text-xs text-muted">proven in Lean by 31 Dec 2027?</p>
      <div className="mt-2 flex items-end gap-3">
        <svg viewBox="0 0 200 60" className="h-14 flex-1 overflow-visible" aria-hidden="true">
          <path
            className="ob-line"
            d="M0 48 L25 44 L45 46 L70 36 L95 38 L120 28 L140 30 L165 20 L200 14"
            fill="none"
            stroke="var(--color-up)"
            strokeWidth="2.5"
            strokeLinejoin="round"
          />
          <circle className="ob-dot" cx="200" cy="14" r="4" fill="var(--color-up)" />
        </svg>
        <div className="h-6 overflow-hidden text-right font-mono text-xl leading-6">
          <div className="ob-ticker">
            {ticks.map((t) => (
              <div key={t} className="h-6">
                {t}%<span className="ml-1 font-sans text-[10px] leading-none text-muted">YES</span>
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-3 flex gap-2 font-sans text-sm font-semibold">
        <span className={cn('ob-tap flex-1 py-1.5 text-center text-white', OUTCOME.yes.strong)}>YES</span>
        <span className="flex-1 border border-rule bg-white py-1.5 text-center text-down">NO</span>
      </div>
    </div>
  );
}

/** 2. A proof: a Lean file goes to the verifier, which accepts it, and the market resolves YES. */
function ProofSketch({ example }: { example: Example }) {
  return (
    <div className="w-80 max-w-full space-y-3">
      <div className="flex items-center gap-2">
        <div className="ob-file shrink-0 border border-frame bg-card px-2.5 py-2 font-mono text-[11px] leading-snug shadow-md">
          <span className="text-muted">Proof.lean</span>
          <br />
          theorem … := by
          <br />
          <span className="text-muted">&nbsp;&nbsp;…</span>
        </div>
        <div className="relative h-0.5 flex-1 bg-rule">
          <span className="ob-packet absolute -top-[3px] size-2 rounded-full bg-accent" />
        </div>
        <div className="ob-verifier relative flex size-16 shrink-0 flex-col items-center justify-center border-2 bg-card shadow-md">
          <span className="font-sans text-[10px] text-muted">Lean</span>
          <span className="ob-spin absolute bottom-2 size-4 rounded-full border-2 border-rule border-t-accent" />
          <span className="ob-check font-sans text-2xl leading-none font-bold text-up">✓</span>
        </div>
      </div>
      <div className="flex justify-end pr-7">
        <span className="ob-wire h-5 w-0.5 bg-up" />
      </div>
      <div className={cn(CARD, 'flex items-center gap-3 px-3 py-2.5')}>
        <ProblemLine example={example} className="min-w-0 flex-1" />
        <span className="grid shrink-0 font-sans text-sm font-semibold">
          <span className="ob-before [grid-area:1/1] text-right font-mono font-normal">
            {pct(example.price)} <span className="font-sans text-[10px] text-muted">YES</span>
          </span>
          <span className={cn('ob-after [grid-area:1/1] px-2 py-0.5 text-white', OUTCOME.yes.strong)}>
            Resolved YES
          </span>
        </span>
      </div>
    </div>
  );
}

/** 3. A new market: a statement is typed, a due date picked, Open pressed, and the market joins the list. */
function CreateSketch() {
  return (
    <div className="w-80 max-w-full space-y-2">
      <div className={cn(CARD, 'rotate-1 space-y-2 px-3 py-3')}>
        <div>
          <p className={LABEL}>Lean statement</p>
          <p className="mt-0.5 border-b border-rule-strong pb-0.5 font-mono text-[11px] whitespace-nowrap">
            <span className="ob-type inline-block overflow-hidden align-bottom">theorem my_conjecture : ∀ n, …</span>
          </p>
        </div>
        <div className="flex items-end gap-3">
          <div className="flex-1">
            <p className={LABEL}>Due</p>
            <p className="mt-0.5 border-b border-rule-strong pb-0.5 font-mono text-[11px]">
              <span className="ob-due">30 Jun 2027</span>&nbsp;
            </p>
          </div>
          <span className="ob-press bg-ink px-3 py-1 font-sans text-xs font-semibold text-white">Open market</span>
        </div>
      </div>
      <div className={cn(CARD, 'px-3 font-serif text-sm')}>
        <div className="ob-row flex items-center gap-2 overflow-hidden border-b border-rule-soft">
          <span className="my-2 bg-accent px-1 font-sans text-[9px] font-bold text-white">NEW</span>
          <span className="flex-1 truncate">My conjecture</span>
          <span className="font-mono text-xs">50%</span>
        </div>
        {[0].map((i) => (
          <div key={i} className="flex items-center gap-3 border-b border-rule-soft py-2.5 last:border-0">
            <span className="block h-2 flex-1 bg-rule-soft" />
            <span className="block h-2 w-8 bg-rule-soft" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** 4. The prompt pasted into an agent in a terminal; the agent signs in and places a trade. */
function AgentSketch({ example }: { example: Example }) {
  return (
    <div
      className={cn(
        'ob-agent w-80 max-w-full -rotate-1 overflow-hidden rounded-md bg-ink font-mono text-[11px] leading-relaxed shadow-lg',
      )}
    >
      <div className="flex items-center gap-1.5 border-b border-white/10 px-3 py-1.5">
        {[0, 1, 2].map((i) => (
          <span key={i} className="size-2 rounded-full bg-white/25" />
        ))}
        <span className="ml-2 text-white/40">~ agent</span>
      </div>
      <div className="space-y-1 px-3 pt-2 pb-3 text-white/80">
        <p className="ob-say">
          <span className="text-white/50">&gt;</span> Follow {AGENT_GUIDE_PATH} and sign in.
        </p>
        <p className="ob-r1 text-white/50">
          <span className="text-green-400">●</span> Read {AGENT_GUIDE_PATH}
        </p>
        <p className="ob-r2">
          <span className="text-green-400">●</span> Signed in. Reading the open markets…
        </p>
        <p className="ob-r3">
          <span className="text-green-400">●</span> Bought YES on{' '}
          {example.number !== undefined ? `P${example.number}` : example.title} at {pct(example.price)}.
        </p>
      </div>
    </div>
  );
}

/**
 * The tour on the home page, by the visitor's A/B arm (#194, `lib/tutorial.ts`): the four steps side by side
 * (`four-steps`, and a visitor in no arm), or, in `no-tour`, only the `[getting started]` link, which opens the same
 * four steps in a dialog. The agent's own box stays in both (`AgentBox` in `app/markets-view.tsx`).
 */
export function HomeTour({
  arm,
  example,
  signedIn,
}: {
  arm: TourArm | undefined;
  example?: MarketJson;
  signedIn: boolean;
}) {
  if (arm === 'no-tour')
    return (
      <div className="mb-6 text-center">
        <GettingStarted example={example} signedIn={signedIn} />
      </div>
    );
  return <OnboardingStrip example={example} signedIn={signedIn} />;
}

/**
 * The dashboard's opening (#78): the tutorial's four steps side by side, each a box with its sketch, title and
 * sentence; on a narrow screen, panels that slide sideways, one at a time. The last box, "Let your agent trade", has
 * only its button, which copies the prompt and opens the tutorial's prompt screen.
 */
export function OnboardingStrip({ example: market, signedIn }: { example?: MarketJson; signedIn: boolean }) {
  const example = exampleOf(market);
  return (
    <ol
      aria-label="How it works"
      className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2 [scrollbar-width:none] lg:grid lg:grid-cols-4 lg:overflow-visible [&::-webkit-scrollbar]:hidden"
    >
      {steps(example, signedIn).map((s, i) => (
        <li
          key={s.key}
          className="flex w-[85%] shrink-0 snap-center flex-col border border-rule bg-card p-3 sm:w-[60%] lg:w-auto"
        >
          {/* The sketch scaled down to the box: drawn for the dialog (224px tall), shown at 70% so its text stays
              legible; its frame is the box's width over 0.7, so scaled it fills the box. */}
          <div className="relative h-[9.8rem] overflow-hidden">
            <div className="absolute top-0 left-1/2 w-[calc(100%/0.7)] origin-top -translate-x-1/2 scale-[0.7]">
              <Art>{s.art}</Art>
            </div>
          </div>
          <h2 className="mt-2 font-serif text-[17px] leading-snug font-normal text-ink">
            <span className="mr-1.5 font-mono text-xs text-muted">{i + 1}</span>
            {/* The agent's box says it in its button: a shorter title, and no sentence (#78). */}
            {s.key === 'agent' ? 'Let your agent trade' : s.title}
          </h2>
          {s.key !== 'agent' && <p className="mt-1 text-[14px] leading-snug text-subtle">{s.body}</p>}
          {s.key === 'agent' && (
            <div className="flex flex-1 items-center justify-center pt-2">
              <GettingStarted example={market} signedIn={signedIn} agentOnly button />
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}
