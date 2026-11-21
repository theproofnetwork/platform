'use client';

import { Dialog as D } from 'radix-ui';
import { cn } from './cn';

/**
 * A modal dialog (Radix `Dialog`: focus is trapped, Escape and the backdrop
 * close it, page scroll is locked). `Dialog` is the root, `DialogTrigger` and
 * `DialogClose` take a child with `asChild`, and `DialogTitle` is the dialog's
 * accessible name, placed where the content wants its heading.
 * For a yes/no question use `ConfirmDialog` instead.
 */
export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;
export const DialogClose = D.Close;
export const DialogTitle = D.Title;

/**
 * The dialog's box: centred on a wide screen, a bottom sheet sliding up on a
 * phone (`narrow`). It sets no heading: place a `DialogTitle` in it.
 */
export function DialogContent({ className, children, ...props }: React.ComponentProps<typeof D.Content>) {
  return (
    <D.Portal>
      <D.Overlay className="fixed inset-0 z-40 bg-ink/30" />
      <D.Content
        aria-describedby={undefined}
        className={cn(
          'fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-32px)] w-[min(440px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto border border-frame bg-card p-6 font-sans text-sm shadow-lg outline-none',
          'narrow:top-auto narrow:bottom-0 narrow:left-0 narrow:max-h-[92dvh] narrow:w-full narrow:translate-x-0 narrow:translate-y-0 narrow:animate-sheet-up narrow:rounded-t-2xl narrow:border-x-0 narrow:border-b-0 narrow:px-5 narrow:pb-[max(1.25rem,env(safe-area-inset-bottom))] motion-reduce:animate-none',
          className,
        )}
        {...props}
      >
        {children}
        <D.Close
          aria-label="Close"
          className="absolute top-3 right-3 cursor-pointer px-1.5 text-lg leading-none text-muted hover:text-ink"
        >
          ×
        </D.Close>
      </D.Content>
    </D.Portal>
  );
}
