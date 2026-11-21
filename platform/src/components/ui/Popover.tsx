'use client';

import { Popover as P } from 'radix-ui';
import { cn } from './cn';

/**
 * A popover in our look, on Radix's primitive, which handles focus, Escape,
 * outside clicks and collision with the viewport edge. From acceptodds.
 */
export const Popover = P.Root;
export const PopoverTrigger = P.Trigger;
/** Closes the popover when its child is used: wrap a menu item (`asChild`) so picking it dismisses the menu. */
export const PopoverClose = P.Close;

export function PopoverContent({
  className,
  align = 'center',
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof P.Content>) {
  return (
    <P.Portal>
      <P.Content
        align={align}
        sideOffset={sideOffset}
        collisionPadding={16}
        className={cn(
          'z-50 w-[min(520px,calc(100vw-32px))] border border-frame bg-card p-3.5 text-left font-sans text-sm shadow-sm outline-none',
          className,
        )}
        {...props}
      />
    </P.Portal>
  );
}
