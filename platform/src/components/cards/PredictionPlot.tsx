'use client';

import { curveWithOrigin, type Forecast } from '@/lib/forecast';
import { shortDate, useWidth } from './useWidth';

/** A market in the plot: its due date, its YES price, and a colour when markets are told apart. */
export interface PlotMarket {
  id: string;
  at: number;
  yes: number;
  color?: string;
}

/**
 * The prediction plot (issue #77): one dot per open market at its due date
 * and YES price, the probability of a proof by each date. The line is the
 * fitted distribution `F̂` from today (`lib/forecast.ts`), so a dot off the
 * line is a market out of step with a later one. A vertical line marks 𝔼,
 * the expected solve date. With `axes`, the probabilities are labelled.
 */
export function PredictionPlot({
  f,
  markets,
  height = 64,
  axes = false,
  scale = 'linear',
  highlight = null,
  onHighlight,
  className,
}: {
  f: Forecast;
  markets: PlotMarket[];
  height?: number;
  axes?: boolean;
  /** The time axis: linear, or a square root, which spreads out the due dates soon after now (being compared, #77). */
  scale?: 'linear' | 'sqrt';
  /** A market drawn larger, as the one hovered or picked elsewhere on the page. */
  highlight?: string | null;
  onHighlight?: (id: string | null) => void;
  className?: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>(280);
  // Without axes, room for a whole dot (radius 3.2 and its stroke) at a due date that is about now.
  const pad = { l: axes ? 30 : 6, r: 8, t: 8, b: 18 };
  const t0 = f.from;
  const t1 = Math.max(f.curve[f.curve.length - 1].at, t0 + 1);
  const along = (t: number) => {
    const u = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
    return scale === 'sqrt' ? Math.sqrt(u) : u;
  };
  const x = (t: number) => pad.l + along(t) * (width - pad.l - pad.r);
  const y = (p: number) => pad.t + (1 - p) * (height - pad.t - pad.b);
  const path = (points: { at: number; price: number }[]) =>
    points.map((p, i) => `${i ? 'L' : 'M'}${x(p.at)},${y(p.price)}`).join('');
  // The line goes through the markets' own prices, so every dot sits on it. Where a later due date is priced
  // lower, the fit the forecast (and 𝔼) uses pools them; it is drawn faintly behind, dashed (#77).
  const line = path([
    { at: t0, price: 0 },
    ...markets.toSorted((a, b) => a.at - b.at).map((m) => ({ at: m.at, price: m.yes })),
  ]);
  const fitted = f.monotone ? null : path(curveWithOrigin(f));
  const e = f.expected;
  // "𝔼 date" under its line, kept off the two end labels.
  const eX = e === null ? null : x(e);
  const eLabelX = eX === null ? null : Math.min(Math.max(eX, pad.l + 70), width - pad.r - 80);
  return (
    <div ref={ref} className={className}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        role="img"
        aria-label={`Prediction: the probability of a proof by each due date${e === null ? '' : `; expected ${shortDate(e)}`}`}
        className="block"
      >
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
              <text x={pad.l - 6} y={y(v) + 3} textAnchor="end" className="fill-faint font-mono text-[10px]">
                {v === 0.5 ? '0.5' : v}
              </text>
            )}
          </g>
        ))}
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
              onPointerEnter={onHighlight && (() => onHighlight(m.id))}
              onPointerLeave={onHighlight && (() => onHighlight(null))}
            />
          );
        })}
        {/* The highlighted market: a guide at its due date and its date and price (issue #77). */}
        {(() => {
          const m = markets.find((x) => x.id === highlight);
          if (!m || !axes) return null;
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
        <text x={pad.l} y={height - 4} className="fill-faint font-mono text-[10px]">
          today
        </text>
        {eLabelX !== null && e !== null && (
          <text x={eLabelX} y={height - 4} textAnchor="middle" className="fill-accent font-mono text-[10px]">
            𝔼 {shortDate(e)}
          </text>
        )}
        <text x={width - pad.r} y={height - 4} textAnchor="end" className="fill-faint font-mono text-[10px]">
          {shortDate(t1)}
        </text>
      </svg>
    </div>
  );
}
