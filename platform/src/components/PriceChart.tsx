'use client';

import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { track } from '@/lib/track';
import { Button, Caption } from '@/components/ui';
import { markLabels, stepIndexAt } from '@/lib/chart';
import { clock, day, dayMonth, pct } from '@/lib/format';
import { DRAG_SLOP, pointsText, priceChange } from '@/lib/chart-measure';

export interface ChartPoint {
  at: string;
  /** One per line; `null` where a line has no price, so it is not drawn there. */
  prices: (number | null)[];
}

const COLORS = ['#1d1d1d', '#b31b1b', '#2f6db3', '#8a6d1f', '#5b8a3a', '#7a4b9a'];

/** The colour of a chart's line `i`, for a legend kept outside the chart. */
export function colorOf(i: number): string {
  return defaultColorOf(i);
}

function defaultColorOf(i: number): string {
  return COLORS[i % COLORS.length];
}

/**
 * Ported from acceptodds.
 *
 * The price timeline: every outcome's price after every fill, against time.
 * A binary market draws only its first outcome (the other is the complement).
 * SVG, server-rendered; on the client, hovering shows a line with the time
 * and every price then, and hovering a legend entry fades the other lines.
 * Drawn at the width it is given, measured, never scaled to fit: scaled down
 * to a phone, its labels would shrink to a few pixels.
 */
export function PriceChart({
  points,
  labels,
  caption,
  binary = labels.length === 2,
  strong = null,
  endings = [],
  colors,
  linear: linearProp,
  onFocusLine,
  onPickLine,
  legend = true,
  from,
}: {
  points: ChartPoint[];
  labels: string[];
  /** Under the chart; none when left out. */
  caption?: ReactNode;
  /** The two outcomes of one market: draw the first only, the other is its complement. */
  binary?: boolean;
  /** The line in front while no legend entry is focused: drawn heavier, the others faded (the picked market). */
  strong?: number | null;
  /** What to write where a line ends instead of its last price, such as a resolved market's outcome ("NO"). */
  endings?: (string | null)[];
  /** Each line's colour, instead of the chart's own. */
  colors?: string[];
  /** Spaced by time (`true`) or by trade; given, the caller switches it and the chart shows no switch. */
  linear?: boolean;
  /** Told when a legend entry is focused (`null` when left), so the page can bring the same market forward elsewhere. */
  onFocusLine?: (i: number | null) => void;
  /**
   * Given, a click with a mouse or pen on a line (within a few pixels of it, where the pointer is) picks it, and
   * hovering near one brings it forward. Not by touch: there a tap reads the prices, and a line is too thin to aim at.
   */
  onPickLine?: (i: number) => void;
  /** The legend under the chart; leave it out where the page lists the lines itself (the challenge page's "Solved by"). */
  legend?: boolean;
  /**
   * Where the time axis starts (ms), when spaced by time: the earliest market creation of the problem, or the start of
   * a zoom (#387). Left out, it starts just before the first fill.
   */
  from?: number;
}) {
  const colorOf = (i: number) => colors?.[i] ?? defaultColorOf(i);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(820);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(240, e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Less tall on a phone, but not in proportion: a plot must stay readable.
  const height = width < 500 ? 180 : 220;
  const [focus, setFocus] = useState<number | null>(null);
  const times = useMemo(() => points.map((p) => new Date(p.at).getTime()), [points]);
  const lines = binary ? [0] : labels.map((_, i) => i);
  // Two axes. By default fills are spaced evenly, not by the clock: trades come
  // in bursts, and on a time axis a few fills hours apart are long flat runs and
  // sheer cliffs. The clock then shows at the two ends and in the hover readout.
  // The linear one is true to time, and starts just before the first fill so the
  // stretch before anyone traded does not squeeze the history.
  const [linearState, setLinear] = useState(false);
  const linear = linearProp ?? linearState;
  const tEnd = times[times.length - 1];
  const t0 =
    linear && from !== undefined
      ? Math.min(from, tEnd)
      : linear && points.length > 1
        ? times[1] - Math.max((tEnd - times[1]) * 0.1, 60_000)
        : times[0];
  const t1 = Math.max(tEnd, t0 + 1);
  const last = Math.max(points.length - 1, 1);
  // The whole of 0..1 (issue #77): a price is a probability, and lines are compared at a glance.
  const lo = 0;
  const hi = 1;
  // The right margin holds each line's latest price.
  const pad = { l: 36, r: 44, t: 8, b: 20 };
  const span = width - pad.l - pad.r;
  const xk = (k: number) => pad.l + (linear ? Math.max(times[k] - t0, 0) / (t1 - t0) : k / last) * span;
  const y = (p: number) => pad.t + (1 - (p - lo) / (hi - lo)) * (height - pad.t - pad.b);

  // Even: straight lines from fill to fill. Linear: a price holds until the next
  // fill, except the opening to the first fill, which is a slope, not a price
  // that held. Flat to the edge after the last. A `null` lifts the pen: the
  // line starts again at the next price.
  const path = (i: number) => {
    let d = '';
    let drawing = false;
    points.forEach((p, k) => {
      const v = p.prices[i];
      if (v === null) {
        // A price holds until the point where it stops.
        if (drawing && linear) d += `H${xk(k)}`;
        drawing = false;
        return;
      }
      const yy = y(v);
      d += !drawing ? `M${xk(k)},${yy}` : linear && k > 1 ? `H${xk(k)}V${yy}` : `L${xk(k)},${yy}`;
      drawing = true;
    });
    return drawing ? d + `H${width - pad.r}` : d;
  };
  // Each line is labelled where it ends: its latest price, or its `endings` entry. One still running at the
  // right edge is labelled in the margin, at its height, nudged apart from the others so none overlap; one that
  // stopped earlier (a resolved market) is labelled at its last point, if it has an ending.
  const lastOf = (i: number) => points.findLastIndex((p) => p.prices[i] !== null);
  const label = (i: number, v: number) => endings[i] ?? pct(v);
  // Ending this close to the edge, a line is labelled in the margin, where labels are kept apart.
  const nearEdge = (k: number) => k === points.length - 1 || xk(k) > width - pad.r - 40;
  const ends = lines
    .flatMap((i) => {
      const k = lastOf(i);
      const v = k >= 0 ? points[k].prices[i]! : null;
      if (v === null || !nearEdge(k) || (k < points.length - 1 && !endings[i])) return [];
      return [{ i, text: label(i, v), at: y(v) }];
    })
    .sort((a, b) => a.at - b.at);
  const stops = lines.flatMap((i) => {
    const k = lastOf(i);
    const text = endings[i];
    return k >= 0 && !nearEdge(k) && text ? [{ i, text, x: xk(k), at: y(points[k].prices[i]!) }] : [];
  });
  for (let k = 1; k < ends.length; k++) ends[k].at = Math.max(ends[k].at, ends[k - 1].at + 13);
  const overflow = ends.length ? ends[ends.length - 1].at - (height - pad.b) : 0;
  if (overflow > 0) for (const e of ends) e.at -= overflow;
  // The line in front: the one focused in the legend, else `strong`. The others fade, further for a hover.
  const lead = focus ?? strong;
  const weight = (i: number) => (lead === i ? 2.6 : 1.8);

  const ticks = [0, 0.5, 1];
  // Days for a long history, clock times for one that fits in a day — with the
  // day too when it is not today, else 16:52 yesterday reads as before 11:05 today.
  const short = t1 - t0 < 86_400_000;
  const today = day(new Date());
  const when = (ms: number) => `${dayMonth(ms)}, ${clock(ms)} UTC`;
  // Days as the markers write them ("08.11"); clock times within a day.
  const date = (ms: number) => (!short ? dayDot(ms) : day(new Date(ms)) === today ? `${clock(ms)} UTC` : when(ms));

  const endsToday = day(new Date(t1)) === today;
  // Regular markers between the two ends, kept clear of their labels: by time, whole days at a
  // step that gives about five; by trade, every so many fills.
  const startText = date(t0);
  const endText = endsToday ? 'now' : date(t1);
  const marks = dateMarks(width, pad, linear, times, t0, t1, xk, {
    l: startText.length * 6.7,
    r: endText.length * 6.7,
  });

  // Even: the pointer snaps to the nearest fill. Linear: it reads the price in force.
  const [hoverPx, setHoverPx] = useState<number | null>(null);
  // The pointer's height, for picking a line: only for a mouse or pen, and only when the chart picks.
  const [hoverPy, setHoverPy] = useState<number | null>(null);
  // Drag and hold (#387): the point where a press began, with the prices there, to show the change to the pointer.
  // `px` is where the pointer went down, `x` where its point is drawn (a fill, when spaced by trade).
  const [anchor, setAnchor] = useState<{ px: number; x: number; ms: number; prices: (number | null)[] } | null>(null);
  // A press that moved is a drag: the click that follows it picks no line.
  const dragged = useRef(false);
  const pointerPx = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return Math.min(Math.max(((e.clientX - r.left) / r.width) * width, pad.l), width - pad.r);
  };
  // The point under a pointer at `px`: its fill, where it is drawn, and its time.
  const locate = (px: number) => {
    const frac = (px - pad.l) / span;
    const k = linear
      ? stepIndexAt(times, t0 + frac * (t1 - t0))
      : Math.min(Math.max(Math.round(frac * last), 0), points.length - 1);
    return { k, x: linear ? px : xk(k), ms: linear ? t0 + frac * (t1 - t0) : times[k] };
  };
  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = pointerPx(e);
    setHoverPx(px);
    setHoverPy(onPickLine && e.pointerType !== 'touch' ? ((e.clientY - r.top) / r.height) * height : null);
    if (anchor && Math.abs(px - anchor.px) > DRAG_SLOP) dragged.current = true;
  };
  const onDown = (e: PointerEvent<SVGSVGElement>) => {
    onMove(e);
    if (e.button !== 0 || points.length < 2) return;
    const px = pointerPx(e);
    const a = locate(px);
    // Captured, so the drag goes on past the chart's edge and its release is seen.
    e.currentTarget.setPointerCapture(e.pointerId);
    dragged.current = false;
    setAnchor({ px, x: a.x, ms: a.ms, prices: points[a.k].prices });
  };
  const here = hoverPx === null ? null : locate(hoverPx);
  const hoverK = here?.k ?? null;
  const hoverX = here?.x ?? null;
  const hoverMs = here?.ms ?? null;
  const at = hoverK === null ? null : points[hoverK];
  // A drag past a few pixels shows the change since it began.
  const measuring = anchor !== null && hoverPx !== null && Math.abs(hoverPx - anchor.px) > DRAG_SLOP;
  // The line under the pointer: the nearest at the pointer's fill, if within a few pixels of it.
  let near: number | null = null;
  if (at && hoverPy !== null && lines.length > 1) {
    let best = 8;
    for (const i of lines) {
      const v = at.prices[i];
      const d = v === null ? Infinity : Math.abs(y(v) - hoverPy);
      if (d < best) [best, near] = [d, i];
    }
  }
  const nearRef = useRef<number | null>(null);
  useEffect(() => {
    if (!onPickLine || nearRef.current === near) return;
    nearRef.current = near;
    onFocusLine?.(near);
  }, [near, onPickLine, onFocusLine]);
  // Best first in the readout, the way the outcomes are listed.
  const readout = [...lines].reverse();
  const faded = (i: number) => lead !== null && lead !== i;
  const dim = focus !== null ? 0.15 : 0.25;

  return (
    <div>
      <div ref={box} className="relative">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          width="100%"
          role="img"
          aria-label="price history"
          className={`touch-pan-y select-none ${near !== null ? 'cursor-pointer' : ''}`}
          onPointerMove={onMove}
          onPointerDown={onDown}
          onPointerUp={() => setAnchor(null)}
          onPointerCancel={() => (setAnchor(null), setHoverPx(null), setHoverPy(null))}
          onPointerLeave={() => (setHoverPx(null), setHoverPy(null))}
          onClick={() => {
            // The click that ends a drag picks nothing.
            if (dragged.current) dragged.current = false;
            else if (near !== null) onPickLine?.(near);
          }}
        >
          {ticks.map((v) => (
            <g key={v}>
              <line
                x1={pad.l}
                x2={width - pad.r}
                y1={y(v)}
                y2={y(v)}
                strokeDasharray={v === 0.5 ? '3 4' : undefined}
                className={v === 0.5 ? 'stroke-rule' : 'stroke-rule-soft'}
              />
              <text x={pad.l - 8} y={y(v) + 4} textAnchor="end" className="fill-muted font-mono text-[11px]">
                {Math.round(v * 100)}%
              </text>
            </g>
          ))}
          {/* Regular date markers (issue #77): calendar steps by time, every so many fills by trade. */}
          {marks.map((m) => (
            <g key={m.x}>
              <line x1={m.x} x2={m.x} y1={pad.t} y2={height - pad.b} className="stroke-rule-soft" />
              <text x={m.x} y={height - 4} textAnchor="middle" className="fill-muted font-mono text-[11px]">
                {m.label}
              </text>
            </g>
          ))}
          {/* The stretch of a drag, and where it began (#387). */}
          {measuring && anchor && hoverX !== null && (
            <g pointerEvents="none">
              <rect
                x={Math.min(anchor.x, hoverX)}
                y={pad.t}
                width={Math.abs(hoverX - anchor.x)}
                height={height - pad.t - pad.b}
                className="fill-accent/10"
              />
              <line x1={anchor.x} x2={anchor.x} y1={pad.t} y2={height - pad.b} className="stroke-faint" />
            </g>
          )}
          {lines.map((i) => (
            <path
              key={i}
              d={path(i)}
              fill="none"
              stroke={colorOf(i)}
              strokeWidth={weight(i)}
              opacity={faded(i) ? dim : 1}
              className="transition-opacity"
            />
          ))}
          {/* The line in front on top of the others. */}
          {lead !== null && lines.includes(lead) && (
            <path d={path(lead)} fill="none" stroke={colorOf(lead)} strokeWidth="2.6" pointerEvents="none" />
          )}
          {hoverX !== null && at && (
            <g pointerEvents="none">
              <line
                x1={hoverX}
                x2={hoverX}
                y1={pad.t}
                y2={height - pad.b}
                strokeDasharray="2 3"
                className="stroke-faint"
              />
              {lines.map((i) => {
                const v = at.prices[i];
                return v === null ? null : (
                  <circle
                    key={i}
                    cx={hoverX}
                    cy={y(v)}
                    r="3.5"
                    fill={colorOf(i)}
                    className="stroke-bg"
                    strokeWidth="1.5"
                    opacity={faded(i) ? dim : 1}
                  />
                );
              })}
            </g>
          )}
          {ends.map((e) => (
            <text
              key={e.i}
              x={width - pad.r + 5}
              y={e.at + 4}
              fill={colorOf(e.i)}
              opacity={faded(e.i) ? dim : 1}
              className={`font-mono text-[11px] transition-opacity ${weight(e.i) > 2 ? 'font-bold' : ''}`}
            >
              {e.text}
            </text>
          ))}
          {stops.map((e) => (
            <g key={e.i} opacity={faded(e.i) ? dim : 1} className="transition-opacity">
              <circle cx={e.x} cy={e.at} r="2.5" fill={colorOf(e.i)} />
              <text
                x={e.x + 5}
                y={e.at < pad.t + 12 ? e.at + 12 : e.at - 5}
                fill={colorOf(e.i)}
                className={`font-mono text-[11px] ${weight(e.i) > 2 ? 'font-bold' : ''}`}
              >
                {e.text}
              </text>
            </g>
          ))}
          <text x={pad.l} y={height - 4} className="fill-muted font-mono text-[11px]">
            {startText}
          </text>
          <text x={width - pad.r} y={height - 4} textAnchor="end" className="fill-muted font-mono text-[11px]">
            {endText}
          </text>
          {/* A dot where each line ends, as in the mockup. */}
          {lines.map((i) => {
            const k = lastOf(i);
            const v = k >= 0 ? points[k].prices[i] : null;
            if (v === null) return null;
            const ex = k === points.length - 1 ? width - pad.r : xk(k);
            return (
              <circle
                key={`end${i}`}
                cx={ex}
                cy={y(v)}
                r={lead === i ? 4 : 3}
                fill={colorOf(i)}
                opacity={faded(i) ? dim : 1}
                className="transition-opacity"
              />
            );
          })}
        </svg>
        {hoverX !== null && hoverMs !== null && at && (
          <div
            className={`pointer-events-none absolute top-1 border border-rule bg-card px-2 py-1 font-mono text-xs whitespace-nowrap shadow-sm ${
              hoverX > width * 0.6 ? '-translate-x-full -ml-2' : 'ml-2'
            }`}
            style={{ left: `${(hoverX / width) * 100}%` }}
          >
            <div className="text-muted">{when(hoverMs)}</div>
            {measuring && anchor && <div className="text-muted">since {when(anchor.ms)}</div>}
            {readout.map((i) => {
              const v = at.prices[i];
              const change = measuring && anchor ? priceChange(anchor.prices[i], v) : null;
              return v === null ? null : (
                <div key={i} className={faded(i) ? 'opacity-40' : lead === i ? 'font-bold' : ''}>
                  <span style={{ color: colorOf(i) }}>━</span> {labels[i]} {pct(v)}
                  {change !== null && <b className="ml-1.5 font-bold text-ink">{pointsText(change)}</b>}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {legend && lines.length > 1 && (
        <Caption className="text-right">
          {lines.map((i) => (
            <span
              key={i}
              tabIndex={0}
              className={`ml-3.5 cursor-default transition-opacity ${faded(i) ? 'opacity-40' : ''} ${lead === i ? 'text-ink' : ''}`}
              onPointerEnter={() => (setFocus(i), onFocusLine?.(i))}
              onPointerLeave={() => (setFocus(null), onFocusLine?.(null))}
              onFocus={() => (setFocus(i), onFocusLine?.(i))}
              onBlur={() => (setFocus(null), onFocusLine?.(null))}
            >
              <span style={{ color: colorOf(i) }}>━</span> {labels[i]}
            </span>
          ))}
        </Caption>
      )}
      {(caption || linearProp === undefined) && (
        <Caption>
          {caption}{' '}
          {linearProp === undefined && (
            <Button
              type="button"
              variant="quiet"
              onClick={() => {
                setLinear(!linear);
                track('chart_axis_toggled', { on: !linear });
              }}
            >
              {linear ? 'space by trade' : 'space by time'}
            </Button>
          )}
        </Caption>
      )}
    </div>
  );
}

const DAY = 86_400_000;

/** "16.10", UTC. */
function dayDot(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

const HOUR = 3_600_000;

/**
 * The chart's date markers: about five, at round times when spaced by time (1,
 * 2, 3, 6 or 12 hours, or 1, 2, 7, 14 or 30 days apart), or at evenly spaced
 * fills when spaced by trade. Labelled by `markLabels` (#78): days while a day
 * or more apart; closer, the hour, with the date only on a day's first marker.
 *
 * No label overlaps another (#78): `ends` are the widths of the labels written at
 * the left and right ends, and a marker whose label (`charWidth` a character)
 * would run into one of them, or into the marker's before it, is left out.
 */
export function dateMarks(
  width: number,
  pad: { l: number; r: number },
  linear: boolean,
  times: number[],
  t0: number,
  t1: number,
  xk: (k: number) => number,
  ends: { l: number; r: number } = { l: 0, r: 0 },
  charWidth = 6.7,
): { x: number; label: string }[] {
  const want = Math.max(2, Math.floor((width - pad.l - pad.r) / 120));
  const marks: { x: number; at: number }[] = [];
  if (linear) {
    const span = t1 - t0;
    const steps = [...[1, 2, 3, 6, 12].map((h) => h * HOUR), ...[1, 2, 7, 14, 30, 61, 91].map((d) => d * DAY)];
    const step = steps.find((s) => span / s <= want) ?? 182 * DAY;
    for (let t = Math.ceil(t0 / step) * step; t < t1; t += step)
      marks.push({ x: pad.l + ((t - t0) / Math.max(span, 1)) * (width - pad.l - pad.r), at: t });
  } else if (times.length >= 3) {
    for (let i = 1; i < want; i++) {
      const k = Math.round((i * (times.length - 1)) / want);
      marks.push({ x: xk(k), at: times[k] });
    }
  }
  // Space kept between two labels.
  const gap = 8;
  let shown = marks;
  // Left out and labelled again until all fit: a marker left out can change the next one's label (the first shown
  // carries its date), so the first marker shown always does.
  for (;;) {
    const labels = markLabels(shown.map((m) => m.at));
    let right = pad.l + ends.l;
    const fits = shown.map((m, i) => {
      const half = (labels[i].length * charWidth) / 2;
      const ok = m.x - half >= right + gap && m.x + half <= width - pad.r - ends.r - gap;
      if (ok) right = m.x + half;
      return ok;
    });
    if (fits.every(Boolean)) return shown.map((m, i) => ({ x: m.x, label: labels[i] }));
    shown = shown.filter((_, i) => fits[i]);
  }
}
