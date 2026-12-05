'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { cn } from './cn';

/**
 * A box that scrolls, with shading at each edge that has more content beyond
 * it (issue #77: "whenever something scrolls there should be a visual
 * indicator"). The shading is drawn over the content and ignores the pointer,
 * so it shows above rows and tags that have backgrounds of their own. `axis`
 * picks the direction; `className` styles the outer box, `scrollClassName`
 * the scrolling one.
 */
export function ScrollArea({
  axis = 'x',
  className,
  scrollClassName,
  bare = false,
  children,
  ...props
}: Omit<React.ComponentProps<'div'>, 'ref'> & {
  axis?: 'x' | 'y';
  scrollClassName?: string;
  /**
   * A row of its own (tags): no scrollbar, the shading shows there is more, and the mouse wheel scrolls it sideways
   * while it can go further that way (#78).
   */
  bare?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const pos = axis === 'x' ? el.scrollLeft : el.scrollTop;
    const max = axis === 'x' ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    const next = { start: pos > 1, end: pos < max - 1 };
    setEdges((e) => (e.start === next.start && e.end === next.end ? e : next));
  }, [axis]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const child of el.children) ro.observe(child);
    return () => ro.disconnect();
  }, [measure]);
  // A vertical wheel turn scrolls a bare row sideways, until it reaches its end; then the page scrolls.
  useEffect(() => {
    const el = ref.current;
    if (!el || !bare || axis !== 'x') return;
    const wheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const max = el.scrollWidth - el.clientWidth;
      if ((e.deltaY > 0 && el.scrollLeft >= max - 1) || (e.deltaY < 0 && el.scrollLeft <= 0)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [bare, axis]);

  const shade = 'pointer-events-none absolute z-10 from-ink/15 to-transparent transition-opacity';
  return (
    <div className={cn('relative min-w-0', className)} {...props}>
      <div
        ref={ref}
        onScroll={measure}
        className={cn(
          // `relative`, so what is placed absolutely inside (a visually hidden `sr-only` note in a cell) is clipped by
          // the box too. Otherwise its containing block is the wrapper, it escapes the clip, and a note past the right
          // edge makes the whole page scroll sideways on a phone (#333).
          'relative',
          axis === 'x' ? 'overflow-x-auto' : 'overflow-y-auto',
          bare && '[scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
          scrollClassName,
        )}
      >
        {children}
      </div>
      <div
        aria-hidden="true"
        data-scroll-shade="start"
        className={cn(
          shade,
          axis === 'x' ? 'inset-y-0 left-0 w-5 bg-linear-to-r' : 'inset-x-0 top-0 h-5 bg-linear-to-b',
          edges.start ? 'opacity-100' : 'opacity-0',
        )}
      />
      <div
        aria-hidden="true"
        data-scroll-shade="end"
        className={cn(
          shade,
          axis === 'x' ? 'inset-y-0 right-0 w-5 bg-linear-to-l' : 'inset-x-0 bottom-0 h-5 bg-linear-to-t',
          edges.end ? 'opacity-100' : 'opacity-0',
        )}
      />
    </div>
  );
}
