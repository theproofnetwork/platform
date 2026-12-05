'use client';

import Link from 'next/link';
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import {
  cardKind,
  challengeForecasts,
  hasMultipleVerifiers,
  openMarkets,
  pointsAbs,
  pointsLabel,
  priceChange,
  shiftLabel,
  shiftTone,
  totalVolumeMicro,
  type CardJson,
  type CardMarket,
  type CardSize,
  type VerifierSource,
} from '@/lib/cards';
import { expectedShiftDays } from '@/lib/forecast';
import { day, money, pct } from '@/lib/format';
import { problemPath } from '@/lib/links';
import { cn, Tip } from '@/components/ui';
import { PredictionPlot } from './PredictionPlot';
import { Sparkline } from './Sparkline';
import { VerifierMark } from './VerifierMark';
import { TitleText } from '@/components/TitleText';
import { plainTitle } from '@/lib/title-math';

const ShowVerifier = createContext(false);

export function VerifierLabelScope({ verifiers, children }: { verifiers: VerifierSource[]; children: ReactNode }) {
  return <ShowVerifier.Provider value={hasMultipleVerifiers(verifiers)}>{children}</ShowVerifier.Provider>;
}

/**
 * A problem in a list (issue #77): a challenge card when two or more of its
 * markets are open, else a market card for the row's market.
 */
export function ProblemCard({ card, size, children }: { card: CardJson; size: CardSize; children?: ReactNode }) {
  return cardKind(card) === 'challenge' ? (
    <ChallengeCard card={card} size={size}>
      {children}
    </ChallengeCard>
  ) : (
    <MarketCard card={card} size={size}>
      {children}
    </MarketCard>
  );
}

/** Where the card links: what a click on one of its hints opens. */
const CardHref = createContext('');

/**
 * A hint on a card's figure, shown at once on hover (#78). Raised above the link that covers the card, so the pointer
 * reaches it, and itself a link to the problem, as the rest of the card is: a click, a Ctrl-click or a middle click
 * does what it does anywhere on the card. No focus stop: the card has many, and its title is the link to reach.
 */
function CardTip({ content, children }: { content: ReactNode; children: ReactNode }) {
  const href = useContext(CardHref);
  return (
    <Tip content={content}>
      <Link href={href} tabIndex={-1} className="relative z-10 text-inherit no-underline">
        {children}
      </Link>
    </Tip>
  );
}

/** The frame every card shares: a box that links to the problem as a whole, with room for links of its own above it. */
function Frame({
  href,
  title,
  size,
  children,
  extra,
}: {
  href: string;
  title: string;
  size: CardSize;
  children: ReactNode;
  extra?: ReactNode;
}) {
  return (
    <article
      aria-label={plainTitle(title)}
      className={cn(
        'group relative border border-rule bg-card px-4 py-3 shadow-[0_1px_2px_rgba(0,0,0,0.04)] transition-colors hover:border-rule-strong',
        size === 'large' && 'py-4',
      )}
    >
      <CardHref.Provider value={href}>{children}</CardHref.Provider>
      {extra}
      {/* The title's link covers the card; the verifier mark and other links sit above it. */}
      <Link href={href} aria-hidden="true" tabIndex={-1} className="absolute inset-0" />
    </article>
  );
}

/** The title. Cards show no short id (`P123`), not even on hover: the problem's page shows it. */
function Title({ href, title, size }: { href: string; title: string; size: CardSize }) {
  const ref = useRef<HTMLHeadingElement>(null);
  // Whether the title is cut off, checked as the pointer enters the card: only then does hovering show it in full, in
  // a tooltip (`[data-title-full]`, app/globals.css; issue #77).
  useEffect(() => {
    const el = ref.current;
    const card = el?.closest('article');
    if (!el || !card) return;
    const enter = () => el.toggleAttribute('data-overflow', el.scrollWidth > el.clientWidth + 1);
    card.addEventListener('mouseenter', enter);
    return () => card.removeEventListener('mouseenter', enter);
  }, []);
  return (
    <h3
      ref={ref}
      data-card-title
      className={cn('min-w-0 truncate font-normal', size === 'large' ? 'text-[19px]' : 'text-[17px]')}
    >
      {/* The full title, shown above the card on hover when this one is cut off. */}
      <span data-title-full aria-hidden="true">
        <TitleText title={title} />
      </span>
      <Link href={href} className="relative z-10 hover:underline">
        <TitleText title={title} />
      </Link>
    </h3>
  );
}

function Volume({ micro, className }: { micro: bigint; className?: string }) {
  return (
    <CardTip content="Volume traded">
      <span className={cn('font-mono text-[13px] whitespace-nowrap text-muted', className)}>{money(micro, 0)}</span>
    </CardTip>
  );
}

/** The colour of 𝔼's move in days: later red, earlier green, none grey (`shiftTone`). */
const SHIFT_TEXT = { later: 'text-down', earlier: 'text-up', same: 'text-faint' } as const;

/**
 * A market's YES price, then its change over the last day, as on a stock
 * ticker: the price in the card's own colour, the change beside it, signed in
 * points and coloured (the owner, on #382). Its outcome once resolved.
 */
function Price({ m, className }: { m: CardMarket; className?: string }) {
  if (m.status === 'resolved' && m.resolvedOutcome)
    return (
      <span className={cn('font-mono text-[15px]', m.resolvedOutcome === 'yes' ? 'text-up' : 'text-down', className)}>
        {m.resolvedOutcome.toUpperCase()} ✓
      </span>
    );
  const d = priceChange(m);
  return (
    <CardTip content={d === null ? 'YES price' : `YES price, ${d > 0 ? 'up' : 'down'} ${pointsAbs(d)} points in a day`}>
      <span className={cn('font-mono text-[15px] whitespace-nowrap', className)}>
        {pct(m.yes)}
        {d !== null && (
          <span className={cn('ml-1.5 text-[13px]', d > 0 ? 'text-up' : 'text-down')}>{pointsLabel(d)}</span>
        )}
      </span>
    </CardTip>
  );
}

function dueLine(m: CardMarket): string {
  if (m.status === 'open') return `due ${day(m.dueAt)}`;
  if (m.status === 'closed') return `closed ${day(m.dueAt)}, verifying`;
  if (m.status === 'voided') return 'voided';
  return `resolved ${m.resolvedOutcome?.toUpperCase() ?? ''}`;
}

/**
 * One market: a problem and one due date, in four sizes (issue #77): the
 * title, the due date, the verifier, the volume and the YES price with its
 * change over a day; `wide` and `large` add its price history.
 */
export function MarketCard({ card, size, children }: { card: CardJson; size: CardSize; children?: ReactNode }) {
  const m = card.markets.find((x) => x.id === card.focus) ?? card.markets[0];
  const href = problemPath(card.problem, m.slug);
  const due = <span className="whitespace-nowrap text-subtle">{dueLine(m)}</span>;
  const showVerifier = useContext(ShowVerifier);
  const volume = <Volume micro={BigInt(m.volumeMicro)} />;
  const price = <Price m={m} />;
  const plot = <Sparkline points={m.history} now={card.now} height={size === 'large' ? 120 : 66} />;
  return (
    <Frame href={href} title={card.problem.title} size={size} extra={children}>
      <Layout
        size={size}
        title={<Title href={href} title={card.problem.title} size={size} />}
        a={due}
        b={showVerifier && <VerifierMark verifier={card.verifier} className="text-subtle" />}
        volume={volume}
        value={price}
        plot={m.history.length > 1 ? plot : null}
      />
    </Frame>
  );
}

/**
 * A problem with several open markets (issue #77): the expected solve date 𝔼
 * from all of them and how it moved in a day (in days, signed, with no arrow: later red, earlier green, none grey), the
 * verifier, the total volume; `wide` and `large` add the prediction plot. In
 * `narrow`, without a forecast, the next market and its price stand in.
 */
export function ChallengeCard({ card, size, children }: { card: CardJson; size: CardSize; children?: ReactNode }) {
  const showVerifier = useContext(ShowVerifier);
  const href = problemPath(card.problem);
  const { now, dayAgo } = challengeForecasts(card);
  const open = openMarkets(card);
  const next = open[0];
  const shift = expectedShiftDays(now, dayAgo);
  const e = now?.expected ?? null;
  const a =
    e !== null ? (
      <CardTip content="Expected solve date for this challenge and verifier">
        <span className="whitespace-nowrap text-subtle">𝔼 {day(new Date(e))}</span>
      </CardTip>
    ) : (
      <span className="whitespace-nowrap text-subtle">next {day(next.dueAt)}</span>
    );
  const value =
    e !== null ? (
      <CardTip
        content={
          shift ? `𝔼 moved ${Math.abs(shift)} days ${shift > 0 ? 'later' : 'earlier'} in a day` : 'No change in a day'
        }
      >
        <span className={cn('font-mono text-[15px] whitespace-nowrap', SHIFT_TEXT[shiftTone(shift ?? 0)])}>
          {shiftLabel(shift ?? 0)}
        </span>
      </CardTip>
    ) : (
      <Price m={next} />
    );
  const plot = now ? (
    <PredictionPlot
      f={now}
      markets={open.map((m) => ({ id: m.id, at: Date.parse(m.dueAt), yes: m.yes }))}
      height={size === 'large' ? 130 : 66}
      axes={size === 'large'}
    />
  ) : null;
  return (
    <Frame href={href} title={card.problem.title} size={size} extra={children}>
      <Layout
        size={size}
        title={<Title href={href} title={card.problem.title} size={size} />}
        a={a}
        b={showVerifier && <VerifierMark verifier={card.verifier} className="text-subtle" />}
        volume={<Volume micro={totalVolumeMicro(card)} />}
        value={value}
        plot={plot}
      />
    </Frame>
  );
}

/**
 * Where each part goes in each size, as in the mockups. `wide` falls back to
 * `narrow`'s arrangement in a narrow container, so one list works on a phone, keeping its chart.
 */
function Layout({
  size,
  title,
  a,
  b,
  volume,
  value,
  plot,
}: {
  size: CardSize;
  title: ReactNode;
  a: ReactNode;
  b: ReactNode;
  volume: ReactNode;
  value: ReactNode;
  plot: ReactNode;
}) {
  const meta = 'flex items-baseline justify-between gap-3 font-serif text-[14px]';
  if (size === 'thin')
    return (
      <div className="space-y-1">
        <div className="flex items-baseline justify-between gap-4">
          {title}
          {volume}
        </div>
        <div className={meta}>
          {a}
          {b}
          {value}
        </div>
      </div>
    );
  /** With `chart`, the plot sits between the volume and the value (a wide card on a phone, #171). */
  const stacked = (chart: ReactNode) => (
    <div className="space-y-1.5">
      {title}
      <div className={meta}>
        {a}
        {b}
      </div>
      <div className={cn('flex justify-between gap-3', chart ? 'items-center' : 'items-baseline')}>
        {volume}
        {chart && <div className="min-w-0 flex-1">{chart}</div>}
        {value}
      </div>
    </div>
  );
  const narrow = stacked(null);
  if (size === 'narrow') return narrow;
  if (size === 'wide')
    return (
      <div className="@container">
        {/* Side by side from 28rem, so it keeps its chart in a half-width column (the home page's grid, issue #77). */}
        <div className="@md:hidden">{stacked(plot)}</div>
        <div className="hidden items-center gap-4 @md:flex">
          {/* The title takes what the chart and the numbers leave; without a plot (no trades yet), that too (#171). */}
          <div className="min-w-0 flex-1 space-y-1.5">
            {title}
            <div className={meta}>
              {a}
              {b}
            </div>
          </div>
          {plot && <div className="w-[30%] shrink-0">{plot}</div>}
          {/* As wide as its numbers, so no gap opens between them and the chart (#171). */}
          <div className="flex min-w-12 shrink-0 flex-col items-end gap-1.5">
            {volume}
            {value}
          </div>
        </div>
      </div>
    );
  return (
    <div className="@container">
      <div className="flex flex-col gap-4 @xl:flex-row @xl:items-center">
        <div className={cn('min-w-0 space-y-2', plot ? '@xl:w-[42%]' : 'flex-1')}>
          {title}
          <div className={meta}>
            {a}
            {b}
          </div>
          <div className="flex items-baseline justify-between gap-3">
            {volume}
            {value}
          </div>
        </div>
        {plot && <div className="min-w-0 flex-1">{plot}</div>}
      </div>
    </div>
  );
}
