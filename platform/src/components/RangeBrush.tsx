'use client';

import { useRef, type PointerEvent } from 'react';
import { dayMonth } from '@/lib/format';
import { shortDate, useWidth } from './cards/useWidth';

/**
 * A zoom for a time chart (issue #77, "Manifold-style"): the whole span with
 * a faint line of its history, the part shown as a window between two
 * handles. Drag a handle to change one end, the window to move it; the arrow
 * keys move a focused handle by a twentieth of the span.
 */
export function RangeBrush({
  start,
  end,
  value,
  onChange,
  line = [],
}: {
  start: number;
  end: number;
  value: [number, number];
  onChange: (v: [number, number]) => void;
  /** A history to draw faintly behind, as (time, 0..1). */
  line?: { at: number; v: number }[];
}) {
  const [ref, width] = useWidth<HTMLDivElement>(400);
  const h = 26;
  const span = Math.max(end - start, 1);
  const x = (t: number) => ((t - start) / span) * width;
  const t = (px: number) => start + (Math.min(Math.max(px, 0), width) / width) * span;
  const drag = useRef<{ kind: 'a' | 'b' | 'window'; px: number; v: [number, number] } | null>(null);
  const minSpan = span / 50;

  // One handler for the handles and the window, which say which they are (`data-kind`).
  function down(e: PointerEvent<SVGElement>) {
    e.stopPropagation();
    const kind = (e.currentTarget as SVGElement).dataset.kind as 'a' | 'b' | 'window';
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    drag.current = { kind, px: e.clientX, v: value };
  }
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d) return;
    const dt = ((e.clientX - d.px) / width) * span;
    const [a, b] = d.v;
    if (d.kind === 'a') onChange([Math.min(Math.max(start, a + dt), b - minSpan), b]);
    else if (d.kind === 'b') onChange([a, Math.max(Math.min(end, b + dt), a + minSpan)]);
    else {
      const shift = Math.min(Math.max(dt, start - a), end - b);
      onChange([a + shift, b + shift]);
    }
  };
  const key = (which: 'a' | 'b') => (e: React.KeyboardEvent) => {
    const step = span / 20;
    const dir = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (!dir) return;
    e.preventDefault();
    const [a, b] = value;
    if (which === 'a') onChange([Math.min(Math.max(start, a + dir * step), b - minSpan), b]);
    else onChange([a, Math.max(Math.min(end, b + dir * step), a + minSpan)]);
  };
  const path = line.map((p, i) => `${i ? 'L' : 'M'}${x(p.at)},${2 + (1 - p.v) * (h - 4)}`).join('');
  const [a, b] = value;
  return (
    <div ref={ref} className="select-none">
      <svg
        viewBox={`0 0 ${width} ${h}`}
        width="100%"
        height={h}
        className="block touch-none"
        onPointerMove={move}
        onPointerUp={() => (drag.current = null)}
        onPointerDown={(e) => {
          // A press outside the window centres it there.
          const r = e.currentTarget.getBoundingClientRect();
          const at = t(((e.clientX - r.left) / r.width) * width);
          const half = (b - a) / 2;
          const c = Math.min(Math.max(at, start + half), end - half);
          onChange([c - half, c + half]);
        }}
      >
        <rect x={0} y={0} width={width} height={h} className="fill-highlight" />
        {path && <path d={path} fill="none" strokeWidth={1} className="stroke-faint" />}
        <rect
          x={x(a)}
          y={0}
          width={Math.max(x(b) - x(a), 2)}
          height={h}
          className="cursor-grab fill-accent/10 stroke-accent/30"
          data-kind="window"
          onPointerDown={down}
        />
        {(['a', 'b'] as const).map((which) => (
          <rect
            key={which}
            x={x(which === 'a' ? a : b) - 3}
            y={-1}
            width={6}
            height={h + 2}
            rx={1}
            tabIndex={0}
            role="slider"
            aria-label={which === 'a' ? 'Start of the zoom' : 'End of the zoom'}
            aria-valuemin={start}
            aria-valuemax={end}
            aria-valuenow={which === 'a' ? a : b}
            aria-valuetext={dayMonth(which === 'a' ? a : b)}
            className="cursor-ew-resize fill-accent outline-none focus-visible:fill-ink"
            data-kind={which}
            onPointerDown={down}
            onKeyDown={key(which)}
          />
        ))}
      </svg>
      <div className="mt-0.5 flex justify-between font-mono text-[10px] text-faint">
        <span>{shortDate(start).slice(0, 5)}</span>
        <span>{shortDate((start + end) / 2).slice(0, 5)}</span>
        <span>today</span>
      </div>
    </div>
  );
}
