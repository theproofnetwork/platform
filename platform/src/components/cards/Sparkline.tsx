'use client';

import { useId } from 'react';
import { shortDate, useWidth } from './useWidth';

/**
 * A market's YES price, trade by trade (the market card's price history, issue #77; by trade, not by
 * time, since #171, as the problem page's chart does by default: a market quiet for weeks doesn't
 * flatten into one step): green above 50%, red below, a dashed line at 50%, a dot at the latest
 * price, the first date and "now" underneath (as in every chart, #78).
 */
export function Sparkline({
  points,
  height = 56,
  className,
}: {
  points: { at: string; yes: number }[];
  now: string;
  height?: number;
  className?: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>(240);
  const id = useId();
  if (points.length === 0) return <div ref={ref} className={className} />;
  const t0 = Date.parse(points[0].at);
  const pad = { t: 4, b: 16 };
  const h = height - pad.t - pad.b;
  // Evenly spaced trades, the last at the right edge.
  const x = (i: number) => (points.length > 1 ? (i / (points.length - 1)) * (width - 4) : width - 4);
  const y = (p: number) => pad.t + (1 - p) * h;
  const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i)},${y(p.yes)}`).join('');
  const last = points[points.length - 1].yes;
  return (
    <div ref={ref} className={className}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        role="img"
        aria-label="YES price history"
        className="block"
      >
        <defs>
          <clipPath id={`${id}a`}>
            <rect x={0} y={0} width={width} height={y(0.5)} />
          </clipPath>
          <clipPath id={`${id}b`}>
            <rect x={0} y={y(0.5)} width={width} height={height} />
          </clipPath>
        </defs>
        <line x1={0} x2={width} y1={y(1)} y2={y(1)} className="stroke-rule-soft" />
        <line x1={0} x2={width} y1={y(0.5)} y2={y(0.5)} strokeDasharray="2 3" className="stroke-rule" />
        <line x1={0} x2={width} y1={y(0)} y2={y(0)} className="stroke-rule-soft" />
        <path d={d} fill="none" strokeWidth={1.5} className="stroke-up" clipPath={`url(#${id}a)`} />
        <path d={d} fill="none" strokeWidth={1.5} className="stroke-down" clipPath={`url(#${id}b)`} />
        <circle cx={width - 4} cy={y(last)} r={2.5} className={last >= 0.5 ? 'fill-up' : 'fill-down'} />
        <text x={0} y={height - 3} className="fill-faint font-mono text-[10px]">
          {shortDate(t0)}
        </text>
        <text x={width - 4} y={height - 3} textAnchor="end" className="fill-faint font-mono text-[10px]">
          now
        </text>
      </svg>
    </div>
  );
}
