'use client';

import { Label } from 'radix-ui';
import { cn } from './cn';

const field =
  'w-full border border-rule-strong bg-white p-[7px] font-sans text-[15px] leading-[normal] text-ink placeholder:text-faint focus:border-ink focus:outline-none disabled:opacity-50 narrow:text-base max-sm:py-2.5';

/** A text field. Full width; no margin (the `Button` under it brings its own). */
export function Input({ className, ...props }: React.ComponentProps<'input'>) {
  return <input className={cn(field, className)} {...props} />;
}

/** A multi-line text field, in the same look as `Input`. */
export function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return <textarea className={cn(field, 'min-h-[70px] p-2 text-sm max-sm:text-base', className)} {...props} />;
}

/**
 * A field with its label above it: the label wraps the control, so clicking
 * it focuses the field and no `id` is needed.
 */
export function Field({
  label,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof Label.Root>, 'children'> & { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <Label.Root className={cn('mt-2.5 block font-sans text-[13px] text-muted', className)} {...props}>
      {label}
      {children}
    </Label.Root>
  );
}
