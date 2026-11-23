'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from './Button';
import { CodeBlock } from './CodeBlock';
import { cn } from './cn';

/**
 * A value to copy (a token, a prompt) with a Copy button that says whether it
 * worked, also to a screen reader (a `role="status"` line beside it). `wrap`
 * breaks a long text over lines instead of scrolling it.
 */
export function CopyField({
  value,
  wrap = false,
  className,
  children,
}: {
  value: string;
  wrap?: boolean;
  className?: string;
  /** More buttons after Copy ("Done"). */
  children?: React.ReactNode;
}) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    let ok = true;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Refused, or no clipboard outside a secure context.
      ok = false;
    }
    // Restart on a repeat click instead of stacking timers.
    clearTimeout(timer.current);
    setResult(ok ? 'copied' : 'failed');
    timer.current = setTimeout(() => setResult(null), ok ? 1500 : 4000);
  }

  return (
    <div className={cn('flex flex-wrap gap-2', wrap ? 'items-start' : 'items-center', className)}>
      <CodeBlock wrap={wrap} className="min-w-0 flex-1">
        {value}
      </CodeBlock>
      <Button type="button" variant="subtle" size="sm" onClick={() => void copy()}>
        {result === 'copied' ? 'Copied' : 'Copy'}
      </Button>
      {children}
      {/* The live region: always mounted, empty until a copy. */}
      <span role="status" className={result === 'failed' ? 'basis-full text-xs text-down' : 'sr-only'}>
        {result === 'copied'
          ? 'Copied'
          : result === 'failed'
            ? 'Could not copy: select the text and copy it yourself.'
            : ''}
      </span>
    </div>
  );
}
