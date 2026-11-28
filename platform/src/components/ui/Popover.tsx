'use client';

import { useRef, useState } from 'react';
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

/**
 * A popover that also opens while a mouse rests on its trigger, for a detail
 * that should show at a glance (a hover card), yet still opens on a tap or a
 * click, and from the keyboard, where there is no hover.
 */
export function HoverPopover({
  trigger,
  children,
  className,
  triggerClassName,
  align = 'start',
}: {
  /** The trigger's content; it is rendered in a button. */
  trigger: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  /** Replaces the trigger's dotted underline, for a trigger that is a mark of its own (a verifier's tick). */
  triggerClassName?: string;
  align?: React.ComponentProps<typeof P.Content>['align'];
}) {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hover = (next: boolean) => (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    if (timer.current) clearTimeout(timer.current);
    // Opens at once (PR #78's review: tooltips show immediately on hover); a short delay closing, so the
    // pointer can cross the gap into the card.
    if (next) setOpen(true);
    else timer.current = setTimeout(() => setOpen(false), 200);
  };
  return (
    <P.Root open={open} onOpenChange={setOpen}>
      <P.Trigger
        type="button"
        onPointerEnter={hover(true)}
        onPointerLeave={hover(false)}
        className={cn(
          'cursor-pointer text-left focus-visible:outline-1 focus-visible:outline-ink',
          triggerClassName ?? 'border-b border-dotted border-rule-strong hover:border-ink',
        )}
      >
        {trigger}
      </P.Trigger>
      <PopoverContent
        align={align}
        onPointerEnter={hover(true)}
        onPointerLeave={hover(false)}
        // Opened by hover, it must not take the focus from where the reader is.
        onOpenAutoFocus={(e) => e.preventDefault()}
        className={cn('w-auto max-w-[calc(100vw-32px)]', className)}
      >
        {children}
      </PopoverContent>
    </P.Root>
  );
}
