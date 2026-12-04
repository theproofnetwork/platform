'use client';

import { Switch as Radix } from 'radix-ui';
import { cn } from './cn';

/**
 * An on/off switch with its label beside it (Radix `Switch`, so it is keyboard- and screen-reader-correct). Use it
 * for a setting that shows or hides something at once; a `Checkbox` is for a choice. `onCheckedChange` gets a plain
 * boolean.
 */
export function Switch({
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
    <label className={cn('inline-flex cursor-pointer items-center gap-2 py-1 has-disabled:cursor-default', className)}>
      <Radix.Root
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        className="relative h-5 w-9 shrink-0 cursor-pointer border border-rule-strong bg-white focus-visible:outline focus-visible:outline-offset-1 focus-visible:outline-ink disabled:cursor-default disabled:opacity-50 data-[state=checked]:border-ink data-[state=checked]:bg-ink"
        {...props}
      >
        <Radix.Thumb className="block size-3.5 translate-x-0.5 bg-ink transition-transform data-[state=checked]:translate-x-[18px] data-[state=checked]:bg-white motion-reduce:transition-none" />
      </Radix.Root>
      {children}
    </label>
  );
}
