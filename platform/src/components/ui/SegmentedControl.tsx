'use client';

import { ToggleGroup } from 'radix-ui';
import { cn } from './cn';

/**
 * A row of mutually exclusive buttons, one always chosen (Radix `ToggleGroup`,
 * arrow keys move between them). The chosen one is filled in ink, or in an
 * option's own colours through its `selectedClassName`, written as
 * `data-[state=on]:` utilities (`OUTCOME[x].selected`).
 */
export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  disabled = false,
  className,
  'aria-label': ariaLabel,
}: {
  value: T;
  onValueChange: (value: T) => void;
  options: { value: T; label: React.ReactNode; selectedClassName?: string }[];
  disabled?: boolean;
  className?: string;
  'aria-label': string;
}) {
  return (
    <ToggleGroup.Root
      type="single"
      value={value}
      // Clicking the chosen one again would clear it: keep it.
      onValueChange={(v) => v && onValueChange(v as T)}
      aria-label={ariaLabel}
      disabled={disabled}
      className={cn('flex gap-1.5', className)}
    >
      {options.map((o) => (
        <ToggleGroup.Item
          key={o.value}
          value={o.value}
          className={cn(
            'flex-1 cursor-pointer border border-rule bg-white px-1 py-[5px] font-sans text-sm leading-[normal]',
            'data-[state=on]:border-ink data-[state=on]:bg-ink data-[state=on]:text-white',
            'data-[disabled]:cursor-default data-[disabled]:opacity-50',
            o.selectedClassName,
          )}
        >
          {o.label}
        </ToggleGroup.Item>
      ))}
    </ToggleGroup.Root>
  );
}
