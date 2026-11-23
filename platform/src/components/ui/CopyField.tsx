'use client';

import { useState } from 'react';
import { Button } from './Button';
import { CodeBlock } from './CodeBlock';
import { cn } from './cn';

/**
 * A value to copy (a token, a prompt) with a Copy button that says when it
 * worked. `wrap` breaks a long text over lines instead of scrolling it.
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
  const [copied, setCopied] = useState(false);
  return (
    <div className={cn('flex gap-2', wrap ? 'items-start' : 'items-center', className)}>
      <CodeBlock wrap={wrap} className="flex-1">
        {value}
      </CodeBlock>
      <Button
        type="button"
        variant="subtle"
        size="sm"
        onClick={() =>
          void navigator.clipboard.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
        }
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
      {children}
    </div>
  );
}
