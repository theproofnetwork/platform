'use client';

import { Checkbox as Radix } from 'radix-ui';
import { cn } from './cn';

/**
 * A checkbox with its label beside it (Radix `Checkbox`, so it is keyboard-
 * and screen-reader-correct and looks the same in every browser).
 * `onCheckedChange` gets a plain boolean.
 */
export function Checkbox({
  checked,
  onCheckedChange,
  disabled,
  children,
  className,
  ...props
}: Omit<React.ComponentProps<typeof Radix.Root>, 'checked' | 'onCheckedChange' | 'children'> & {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** The label. */
  children: React.ReactNode;
}) {
  return (
    <label className={cn('inline-flex cursor-pointer items-center gap-2 has-disabled:cursor-default', className)}>
      <Radix.Root
        checked={checked}
        onCheckedChange={(c) => onCheckedChange(c === true)}
        disabled={disabled}
        className="flex size-4 shrink-0 cursor-pointer items-center justify-center border border-rule-strong bg-white text-white focus-visible:outline focus-visible:outline-offset-1 focus-visible:outline-ink disabled:cursor-default disabled:opacity-50 data-[state=checked]:border-ink data-[state=checked]:bg-ink"
        {...props}
      >
        {/* Always there, hidden while unchecked: a tick that came and went moved the box's baseline,
            and so the box and its label, by 2px on every click. */}
        <Radix.Indicator forceMount className="data-[state=unchecked]:invisible">
          <svg viewBox="0 0 12 12" className="size-3" aria-hidden>
            <path d="M2.5 6.2 5 8.6l4.5-5" fill="none" stroke="currentColor" strokeWidth="1.8" />
          </svg>
        </Radix.Indicator>
      </Radix.Root>
      {children}
    </label>
  );
}
