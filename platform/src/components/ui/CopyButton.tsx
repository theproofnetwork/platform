'use client';

import { Button, type ButtonProps } from './Button';
import { useCopy } from './useCopy';

/**
 * A button that copies `value` without showing it, for an action beside
 * others (a comment's "copy link"), and says whether it worked, also to a
 * screen reader. `CopyField` shows the value with its own Copy button.
 */
export function CopyButton({
  value,
  label = 'Copy',
  copiedLabel = 'Copied',
  failedText = 'Could not copy.',
  onCopied,
  ...props
}: Omit<ButtonProps, 'onClick' | 'children' | 'value' | 'asChild'> & {
  value: string;
  label?: string;
  copiedLabel?: string;
  /** Shown when the browser refuses: say where else to get the value. */
  failedText?: string;
  /** Called when it is pressed (to count it). */
  onCopied?: () => void;
}) {
  const { result, copy } = useCopy();
  return (
    <>
      <Button
        type="button"
        {...props}
        onClick={() => {
          onCopied?.();
          void copy(value);
        }}
      >
        {result === 'copied' ? copiedLabel : label}
      </Button>
      {/* The live region: always mounted, empty until a copy. */}
      <span role="status" className={result === 'failed' ? 'text-xs text-down' : 'sr-only'}>
        {result === 'copied' ? copiedLabel : result === 'failed' ? failedText : ''}
      </span>
    </>
  );
}
