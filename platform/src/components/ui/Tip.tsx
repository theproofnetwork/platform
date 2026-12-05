'use client';

import { Tooltip as T } from 'radix-ui';
import { useRef, useState } from 'react';
import { cn } from './cn';

/**
 * A short hint that shows at once while the pointer rests on its child, or while the child has the keyboard focus:
 * instead of a `title`, which waits and can't be reached from the keyboard (#78's review). The child must be one
 * element that takes a ref; give a plain `<span>` a `tabIndex={0}` so the keyboard reaches it too.
 */
export function Tip({
  content,
  children,
  side = 'top',
  className,
  tap = children.type === 'span',
}: {
  content: React.ReactNode;
  children: React.ReactElement;
  side?: React.ComponentProps<typeof T.Content>['side'];
  className?: string;
  /**
   * A tap opens it, for a finger neither hovers nor focuses (#333). On by default for a plain `<span>`, which only says
   * what it is; off for a button, whose tap does something and should not also show a hint (a toolbar's).
   */
  tap?: boolean;
}) {
  // Radix leaves a touch alone, so the tip is held open here when a finger taps. It closes as for a mouse: a tap
  // anywhere else, or Escape.
  const [open, setOpen] = useState(false);
  const touched = useRef(false);
  return (
    // One line as long as it fits (up to 36rem, about 85 characters), wrapping only beyond that or on a narrow screen.
    // Not hoverable (#78): it says one thing and closes as the pointer leaves its trigger. Hover cards with links
    // (`HoverPopover`) are the ones to move into.
    <T.Provider delayDuration={0} skipDelayDuration={0} disableHoverableContent>
      <T.Root open={open} onOpenChange={setOpen}>
        <T.Trigger
          asChild
          onPointerDown={(e) => (touched.current = e.pointerType === 'touch')}
          // Radix closes the tip on a click; for a tap the default is prevented, which skips that, and the tip opens.
          onClick={(e) => {
            if (!tap || !touched.current) return;
            e.preventDefault();
            setOpen(true);
          }}
        >
          {children}
        </T.Trigger>
        <T.Portal>
          <T.Content
            side={side}
            sideOffset={6}
            collisionPadding={16}
            className={cn(
              'pointer-events-none z-50 w-max max-w-[min(36rem,calc(100vw-2rem))] rounded-[3px] bg-ink px-2 py-1 font-sans text-[13px] leading-snug text-card shadow-sm',
              className,
            )}
          >
            {content}
          </T.Content>
        </T.Portal>
      </T.Root>
    </T.Provider>
  );
}
