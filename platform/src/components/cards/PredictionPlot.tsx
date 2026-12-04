'use client';

import { useId, useState, type PointerEvent } from 'react';
import { HoverPopover } from '@/components/ui';
import { DRAG_SLOP, dayChange, daysText } from '@/lib/chart-measure';
import { curveWithOrigin, type Forecast } from '@/lib/forecast';
import { pct } from '@/lib/format';
import { dateMarks } from '../PriceChart';
import { shortDate, useWidth } from './useWidth';

/** A market in the plot: its due date, its YES price, and a colour when markets are told apart. */
export interface PlotMarket {
  id: string;
  at: number;
  yes: number;
  color?: string;
}

/** About how wide a label of `chars` characters is in the plot's 10px monospace. */
const labelWidth = (chars: number) => chars * 6.2;

/**
 * The prediction plot (issue #77): one dot per open market at its due date
 * and YES price, the probability of a proof by each date. The line goes
 * through the markets' prices from 0 now; where a later date is priced lower,
 * the fitted distribution `F̂` (`lib/forecast.ts`), which 𝔼 comes from, is
 * drawn faintly behind. A vertical line marks 𝔼, the expected solve date, and
 * its label keeps its place under that line. With `axes`, the probabilities
 * are labelled, the time axis has regular date markers, and 𝔼 explains itself
 * on hover. With `axes`, dragging (a finger too) shows the change in days from where the press began to
 * the pointer (#387).
 */
export function PredictionPlot({
  f,
  markets,
  height = 64,
  axes = false,
  highlight = null,
  onHighlight,
  range,
  className,
}: {
  f: Forecast;
  markets: PlotMarket[];
  height?: number;
  axes?: boolean;
  /** A market drawn larger, as the one hovered or picked elsewhere on the page. */
  highlight?: string | null;
  /** Told the market the pointer is near (within a quarter of the way to the next one), or `null`. */
  onHighlight?: (id: string | null) => void;
  /** The part of the time axis shown (ms), as zoomed by a range brush; all of it when left out. */
  range?: [number, number];
  className?: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>(280);
  const clip = useId();
  // Without axes, room for a whole dot (radius 3.2 and its stroke) at a due date that is about now.
  const pad = { l: axes ? 34 : 6, r: 8, t: 8, b: 18 };
  const [t0, t1] = range ?? [f.from, Math.max(f.curve[f.curve.length - 1].at, f.from + 1)];
  const x = (t: number) => pad.l + ((t - t0) / Math.max(t1 - t0, 1)) * (width - pad.l - pad.r);
  const y = (p: number) => pad.t + (1 - p) * (height - pad.t - pad.b);
  const path = (points: { at: number; price: number }[]) =>
    points.map((p, i) => `${i ? 'L' : 'M'}${x(p.at)},${y(p.price)}`).join('');
  const sorted = [...markets].sort((a, b) => a.at - b.at);
  // The line goes through the markets' own prices, so every dot sits on it. Where a later due date is priced
  // lower, the fit the forecast (and 𝔼) uses pools them; it is drawn faintly behind, dashed (#77).
  const line = path([{ at: f.from, price: 0 }, ...sorted.map((m) => ({ at: m.at, price: m.yes }))]);
  const fitted = f.monotone ? null : path(curveWithOrigin(f));

  // The bottom labels. 𝔼 has priority: it stays under its line, kept inside the plot, and "now" or the end date
  // give way when they would run into it.
  const e = f.expected;
  const eX = e === null || e < t0 || e > t1 ? null : x(e);
  const eText = e === null ? '' : `𝔼 ${shortDate(e)}`;
  const eHalf = labelWidth(eText.length) / 2;
  const eLabelX = eX === null ? null : Math.min(Math.max(eX, pad.l + eHalf), width - pad.r - eHalf);
  const startText = range && range[0] > f.from + 60_000 ? shortDate(t0) : 'now';
  const endText = shortDate(t1);
  const clear = (from: number, to: number) =>
    eLabelX === null || to + 6 < eLabelX - eHalf || from - 6 > eLabelX + eHalf;
  const showStart = clear(pad.l, pad.l + labelWidth(startText.length));
  const showEnd = clear(width - pad.r - labelWidth(endText.length), width - pad.r);
  // Regular date markers (#77), their labels only where nothing else is written.
  const marks = axes
    ? dateMarks(
        width,
        pad,
        true,
        [],
        t0,
        t1,
        () => 0,
        {
          l: showStart ? labelWidth(startText.length) : 0,
          r: showEnd ? labelWidth(endText.length) : 0,
        },
        labelWidth(1),
      )
    : [];

  // Hover: the market whose due date the pointer is near, within a quarter of the way to the next one either side.
  const [pointer, setPointer] = useState<number | null>(null);
  const near = (px: number): string | null => {
    let best: string | null = null;
    sorted.forEach((m, i) => {
      const mx = x(m.at);
      const left = i > 0 ? mx - x(sorted[i - 1].at) : mx - pad.l;
      const right = i < sorted.length - 1 ? x(sorted[i + 1].at) - mx : width - pad.r - mx;
      const reach = Math.max(6, 0.25 * (px < mx ? left : right));
      if (Math.abs(px - mx) <= reach) best = m.id;
    });
    return best;
  };
  // Drag and hold (#387): where a press began, to show the days from there to the pointer.
  const [anchor, setAnchor] = useState<{ px: number; x: number; at: number } | null>(null);
  const dateAt = (px: number) => t0 + ((px - pad.l) / Math.max(width - pad.l - pad.r, 1)) * (t1 - t0);
  // Where a pointer at `px` points: a market's due date when it is near one, else the date under it.
  const pointAt = (px: number) => {
    const m = sorted.find((m) => m.id === near(px));
    return m ? { x: x(m.at), at: m.at } : { x: px, at: dateAt(px) };
  };
  const pointerPx = (ev: PointerEvent<SVGSVGElement>) => {
    const r = ev.currentTarget.getBoundingClientRect();
    return Math.min(Math.max(((ev.clientX - r.left) / r.width) * width, pad.l), width - pad.r);
  };
  const move = (ev: PointerEvent<SVGSVGElement>) => {
    const px = pointerPx(ev);
    setPointer(px);
    if (!onHighlight) return;
    const id = near(px);
    if (id !== highlight) onHighlight(id);
  };
  const down = (ev: PointerEvent<SVGSVGElement>) => {
    move(ev);
    if (ev.button !== 0) return;
    const px = pointerPx(ev);
    // Captured, so the drag goes on past the plot's edge and its release is seen.
    ev.currentTarget.setPointerCapture(ev.pointerId);
    setAnchor({ px, ...pointAt(px) });
  };
  const leave = () => {
    setPointer(null);
    setAnchor(null);
    onHighlight?.(null);
  };
  const measuring = axes && anchor !== null && pointer !== null && Math.abs(pointer - anchor.px) > DRAG_SLOP;
  const current = measuring && pointer !== null ? pointAt(pointer) : null;

  return (
    <div ref={ref} className={`relative ${className ?? ''}`}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        role="img"
        aria-label={`Prediction: the probability of a proof by each due date${e === null ? '' : `; expected ${shortDate(e)}`}`}
        className={axes ? 'block touch-pan-y select-none' : 'block'}
        onPointerMove={onHighlight || axes ? move : undefined}
        onPointerDown={axes ? down : undefined}
        onPointerUp={axes ? () => setAnchor(null) : undefined}
        onPointerCancel={axes ? leave : undefined}
        onPointerLeave={onHighlight || axes ? leave : undefined}
      >
        <defs>
          <clipPath id={clip}>
            <rect x={pad.l - 6} y={0} width={width - pad.l - pad.r + 12} height={height - pad.b + 6} />
          </clipPath>
        </defs>
        {[0, 0.5, 1].map((v) => (
          <g key={v}>
            <line
              x1={pad.l}
              x2={width - pad.r}
              y1={y(v)}
              y2={y(v)}
              strokeDasharray={v === 0.5 ? '2 3' : undefined}
              className={v === 0.5 ? 'stroke-rule' : 'stroke-rule-soft'}
            />
            {axes && (
              <text x={pad.l - 6} y={y(v) + 3} textAnchor="end" className="fill-muted font-mono text-[10px]">
                {Math.round(v * 100)}%
              </text>
            )}
          </g>
        ))}
        {marks.map((m) => (
          <g key={m.x}>
            <line x1={m.x} x2={m.x} y1={pad.t} y2={height - pad.b} className="stroke-rule-soft" />
            {clear(m.x - labelWidth(m.label.length) / 2, m.x + labelWidth(m.label.length) / 2) && (
              <text x={m.x} y={height - 4} textAnchor="middle" className="fill-muted font-mono text-[10px]">
                {m.label}
              </text>
            )}
          </g>
        ))}
        <g clipPath={`url(#${clip})`}>
          {eX !== null && <line x1={eX} x2={eX} y1={pad.t} y2={height - pad.b} className="stroke-accent/40" />}
          {fitted && <path d={fitted} fill="none" strokeWidth={1} strokeDasharray="3 3" className="stroke-accent/45" />}
          <path d={line} fill="none" strokeWidth={1.5} className="stroke-accent" />
          {markets.map((m) => {
            const big = highlight === m.id;
            return (
              <circle
                key={m.id}
                cx={x(m.at)}
                cy={y(m.yes)}
                r={big ? 5 : 3.2}
                strokeWidth={1.5}
                className="fill-card stroke-accent"
                style={m.color ? { stroke: m.color, fill: big ? m.color : undefined } : undefined}
              />
            );
          })}
        </g>
        {/* The highlighted market: a guide at its due date and its date and price (issue #77). */}
        {(() => {
          const m = markets.find((x) => x.id === highlight);
          if (!m || !axes || m.at < t0 || m.at > t1) return null;
          const hx = x(m.at);
          const right = hx > width * 0.7;
          return (
            <g pointerEvents="none">
              <line x1={hx} x2={hx} y1={pad.t} y2={height - pad.b} strokeDasharray="2 3" className="stroke-faint" />
              <text
                x={right ? hx - 9 : hx + 9}
                y={Math.max(pad.t + 10, y(m.yes) - 9)}
                textAnchor={right ? 'end' : 'start'}
                className="fill-ink font-mono text-[11px] font-bold"
              >
                {shortDate(m.at)} · {Math.round(m.yes * 100)}%
              </text>
            </g>
          );
        })()}
        {/* The stretch of a drag, and where it began (#387). */}
        {anchor && current && (
          <g pointerEvents="none">
            <rect
              x={Math.min(anchor.x, current.x)}
              y={pad.t}
              width={Math.abs(current.x - anchor.x)}
              height={height - pad.t - pad.b}
              className="fill-accent/10"
            />
            <line x1={anchor.x} x2={anchor.x} y1={pad.t} y2={height - pad.b} className="stroke-faint" />
            <line x1={current.x} x2={current.x} y1={pad.t} y2={height - pad.b} className="stroke-faint" />
          </g>
        )}
        {/* A faint guide where the pointer is, so the reach of each due date can be felt. */}
        {pointer !== null && axes && highlight === null && (
          <line
            x1={pointer}
            x2={pointer}
            y1={pad.t}
            y2={height - pad.b}
            strokeDasharray="1 3"
            className="stroke-rule"
            pointerEvents="none"
          />
        )}
        {showStart && (
          <text x={pad.l} y={height - 4} className="fill-muted font-mono text-[10px]">
            {startText}
          </text>
        )}
        {eLabelX !== null && !axes && (
          <text x={eLabelX} y={height - 4} textAnchor="middle" className="fill-accent font-mono text-[10px]">
            {eText}
          </text>
        )}
        {showEnd && (
          <text x={width - pad.r} y={height - 4} textAnchor="end" className="fill-muted font-mono text-[10px]">
            {endText}
          </text>
        )}
      </svg>
      {anchor && current && (
        <div
          className={`pointer-events-none absolute top-1 border border-rule bg-card px-2 py-1 font-mono text-xs whitespace-nowrap shadow-sm ${
            current.x > width * 0.6 ? '-translate-x-full -ml-2' : 'ml-2'
          }`}
          style={{ left: `${(current.x / width) * 100}%` }}
        >
          <div className="font-bold">{daysText(dayChange(anchor.at, current.at))}</div>
          <div className="text-muted">
            {shortDate(anchor.at)} → {shortDate(current.at)}
          </div>
        </div>
      )}
      {/* With axes, 𝔼 explains itself on hover (#77). */}
      {eLabelX !== null && axes && e !== null && (
        <div
          className="absolute bottom-0 -translate-x-1/2 font-mono text-[10px] leading-[14px]"
          style={{ left: `${(eLabelX / width) * 100}%` }}
        >
          <HoverPopover trigger={<span className="text-accent">{eText}</span>} className="max-w-80 text-[13px]">
            {/* Short, as #78 asked. */}
            <p>
              <b>𝔼 {shortDate(e)}</b>: the expected date of a proof, from the markets’ prices.
            </p>
            <p className="mt-1 text-muted">
              If proved by {shortDate(f.curve[f.curve.length - 1].at)} ({pct(f.solvedByLast)} likely).
              {!f.monotone && ' Dashed: the closest rising fit.'}
            </p>
          </HoverPopover>
        </div>
      )}
    </div>
  );
}
