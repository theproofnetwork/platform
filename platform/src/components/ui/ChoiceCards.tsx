'use client';

import { RadioGroup } from 'radix-ui';
import { cn } from './cn';

/**
 * A choice of one among a few cards, each showing what it stands for (Radix `RadioGroup`: the arrow keys move
 * between them, and a screen reader hears a radio group). The chosen card has an ink frame. An option's `aside`
 * (a link to its details) sits in the card's bottom right corner, outside the radio button, so it stays a link
 * of its own.
 */
export function ChoiceCards<T extends string>({
  value,
  onValueChange,
  options,
  disabled = false,
  className,
  'aria-label': ariaLabel,
}: {
  value: T;
  onValueChange: (value: T) => void;
  options: { value: T; label: React.ReactNode; aside?: React.ReactNode }[];
  disabled?: boolean;
  className?: string;
  'aria-label': string;
}) {
  return (
    <RadioGroup.Root
      value={value}
      onValueChange={(v) => onValueChange(v as T)}
      aria-label={ariaLabel}
      disabled={disabled}
      className={cn('grid gap-2 sm:grid-cols-2', className)}
    >
      {options.map((o) => (
        <div key={o.value} className="relative">
          <RadioGroup.Item
            value={o.value}
            className={cn(
              'flex size-full cursor-pointer flex-col justify-start border border-rule bg-card p-3 text-left',
              'hover:border-rule-strong focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ink',
              'data-[state=checked]:border-ink data-[state=checked]:shadow-[inset_0_0_0_1px_var(--color-ink)]',
              'disabled:cursor-default disabled:opacity-60',
              o.aside !== undefined && 'pb-8',
            )}
          >
            {o.label}
          </RadioGroup.Item>
          {o.aside !== undefined && <div className="absolute right-3 bottom-2.5">{o.aside}</div>}
        </div>
      ))}
    </RadioGroup.Root>
  );
}
