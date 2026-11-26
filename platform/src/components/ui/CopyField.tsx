'use client';

import { Button } from './Button';
import { CodeBlock } from './CodeBlock';
import { cn } from './cn';
import { useCopy } from './useCopy';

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
  onCopied,
}: {
  value: string;
  wrap?: boolean;
  className?: string;
  /** Called when the Copy button is pressed (to count it). */
  onCopied?: () => void;
  /** More buttons after Copy ("Done"). */
  children?: React.ReactNode;
}) {
  const { result, copy } = useCopy();

  return (
    <div className={cn('flex flex-wrap gap-2', wrap ? 'items-start' : 'items-center', className)}>
      <CodeBlock wrap={wrap} className="min-w-0 flex-1">
        {value}
      </CodeBlock>
      <Button
        type="button"
        variant="subtle"
        size="sm"
        onClick={() => {
          onCopied?.();
          void copy(value);
        }}
      >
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
