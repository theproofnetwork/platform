'use client';

import { useEffect, useRef, useState } from 'react';
import { Button, cn } from '@/components/ui';

/** How tall one comment may be before it folds, in ems of its text (#206): about 20 lines. */
export const COMMENT_MAX_EM = 30;

/**
 * Its children, at most `maxEm` tall (#206), the rest faded out under a "Show more" that unfolds it. KaTeX is bounded
 * per formula, but a comment of many large formulas could still make the page thousands of ems tall for everyone.
 * Folded from the start, also before the script runs, so the page never jumps; the button appears only when
 * something is hidden.
 */
export function Clamped({
  children,
  maxEm = COMMENT_MAX_EM,
  className,
}: {
  children: React.ReactNode;
  maxEm?: number;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useEffect(() => {
    const el = box.current;
    // Unfolded, everything shows: keep what was measured folded, so "Show less" stays.
    if (!el || open) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    // Images, fonts and formulas change the height after the first paint.
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    for (const child of el.children) watch.observe(child);
    return () => watch.disconnect();
  }, [open]);

  const folded = !open;
  return (
    <div className={className}>
      <div
        ref={box}
        data-clamped={folded ? 'folded' : 'open'}
        style={folded ? { maxHeight: `${maxEm}em` } : undefined}
        className={cn(
          folded && 'overflow-hidden',
          folded && overflows && '[mask-image:linear-gradient(to_bottom,black_75%,transparent)]',
        )}
      >
        {children}
      </div>
      {overflows && (
        <Button
          variant="quiet"
          className="font-sans text-xs underline"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? 'Show less' : 'Show more'}
        </Button>
      )}
    </div>
  );
}
