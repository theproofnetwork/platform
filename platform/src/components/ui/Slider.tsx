'use client';

import { Slider as Radix } from 'radix-ui';
import { cn } from './cn';

/**
 * One value on a line, dragged or moved with the arrow keys (Radix `Slider`): a thin ink track, filled up to a round
 * handle. `value` and `onValueChange` take a plain number; the handle is named by `aria-label`.
 */
export function Slider({
  value,
  onValueChange,
  min,
  max,
  step = 1,
  disabled = false,
  className,
  'aria-label': ariaLabel,
  ...props
}: Omit<React.ComponentProps<typeof Radix.Root>, 'value' | 'defaultValue' | 'onValueChange' | 'children'> & {
  value: number;
  onValueChange: (value: number) => void;
  min: number;
  max: number;
  'aria-label': string;
}) {
  return (
    <Radix.Root
      value={[value]}
      onValueChange={([v]) => onValueChange(v)}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      className={cn('relative flex h-6 w-full touch-none items-center select-none', className)}
      {...props}
    >
      <Radix.Track className="relative h-[3px] grow bg-rule-strong">
        <Radix.Range className="absolute h-full bg-ink" />
      </Radix.Track>
      <Radix.Thumb
        aria-label={ariaLabel}
        className="block size-4 cursor-pointer rounded-full border border-ink bg-card focus-visible:outline focus-visible:outline-offset-2 focus-visible:outline-ink data-[disabled]:cursor-default data-[disabled]:opacity-50"
      />
    </Radix.Root>
  );
}
