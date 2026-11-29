'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from './Button';
import { cn } from './cn';

/**
 * Long content cut to `max` pixels high, fading out, with "Show more" / "Show less" (#78: a long problem
 * description). Content that fits is shown as it is, without the button.
 */
export function Clamp({
  max = 260,
  className,
  children,
}: {
  max?: number;
  className?: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // A little slack, so content just over the limit isn't cut for a line.
    const measure = () => setTall(el.scrollHeight > max + 48);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [max]);
  const cut = tall && !open;
  return (
    <div className={className}>
      <div ref={ref} className={cn('relative', cut && 'overflow-hidden')} style={cut ? { maxHeight: max } : undefined}>
        {children}
        {cut && (
          <div aria-hidden="true" className="absolute inset-x-0 bottom-0 h-12 bg-linear-to-t from-bg to-transparent" />
        )}
      </div>
      {tall && (
        <Button
          type="button"
          variant="link"
          className="mt-1 font-sans text-[13px]"
          onClick={() => setOpen(!open)}
          aria-expanded={open}
        >
          {open ? 'Show less' : 'Show more'}
        </Button>
      )}
    </div>
  );
}
