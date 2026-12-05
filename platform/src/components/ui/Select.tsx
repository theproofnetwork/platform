'use client';

import { ChevronDown } from 'lucide-react';
import { Select as S } from 'radix-ui';
import { useId } from 'react';
import { cn } from './cn';

export interface SelectOption<T extends string> {
  value: T;
  /** What the list shows for it. */
  label: React.ReactNode;
  /** What the closed control shows when it is chosen; `label` by default. */
  selectedLabel?: React.ReactNode;
  disabled?: boolean;
}

/**
 * Pick one of a list (Radix `Select`: keyboard, typeahead and screen readers
 * come with it), in the look of `Input`. For a few short options side by side
 * use `SegmentedControl`; this is for a list that can grow.
 */
export function Select<T extends string>({
  value,
  onValueChange,
  options,
  placeholder,
  disabled = false,
  className,
  'aria-label': ariaLabel,
}: {
  /** The chosen option; `null` for none yet, which shows `placeholder`. */
  value: T | null;
  onValueChange: (value: T) => void;
  options: SelectOption<T>[];
  placeholder?: React.ReactNode;
  disabled?: boolean;
  className?: string;
  'aria-label': string;
}) {
  const chosen = options.find((o) => o.value === value);
  const valueId = useId();
  return (
    // Radix takes '' as no choice.
    <S.Root value={value ?? ''} onValueChange={(v) => onValueChange(v as T)} disabled={disabled}>
      <S.Trigger
        aria-label={ariaLabel}
        aria-describedby={chosen ? valueId : undefined}
        className={cn(
          'flex w-full cursor-pointer items-center justify-between gap-2 border border-rule-strong bg-white px-2 py-[7px] text-left font-sans text-[15px] leading-[normal] text-ink',
          'focus:border-ink focus:outline-none data-[state=open]:border-ink disabled:cursor-default disabled:opacity-50',
          className,
        )}
      >
        <span id={valueId} className={cn('min-w-0 flex-1', !chosen && 'text-faint')}>
          {chosen ? (chosen.selectedLabel ?? chosen.label) : placeholder}
        </span>
        <S.Icon asChild>
          <ChevronDown className="size-3 shrink-0 text-muted" />
        </S.Icon>
      </S.Trigger>
      <S.Portal>
        <S.Content
          position="popper"
          sideOffset={4}
          collisionPadding={16}
          className="z-50 max-h-[min(360px,var(--radix-select-content-available-height))] w-[var(--radix-select-trigger-width)] overflow-hidden border border-frame bg-card font-sans text-sm shadow-sm"
        >
          <S.Viewport className="p-1">
            {options.map((o) => (
              <S.Item
                key={o.value}
                value={o.value}
                disabled={o.disabled}
                className={cn(
                  'flex cursor-pointer items-center gap-2 px-2 py-1.5 outline-none select-none',
                  'data-[highlighted]:bg-highlight data-[state=checked]:font-semibold data-[disabled]:cursor-default data-[disabled]:opacity-50',
                )}
              >
                <S.ItemText asChild>
                  <span className="min-w-0 flex-1">{o.label}</span>
                </S.ItemText>
              </S.Item>
            ))}
          </S.Viewport>
        </S.Content>
      </S.Portal>
    </S.Root>
  );
}
