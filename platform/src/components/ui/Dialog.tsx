'use client';

import { createContext, use, useEffect, useId, useRef, useState } from 'react';
import { Slot } from 'radix-ui';
import { cn } from './cn';

/**
 * A modal dialog on the native `<dialog>`, opened with `showModal()`: the
 * browser makes the page inert, keeps focus inside, closes it on Escape and
 * the back gesture, and gives focus back to the trigger. The page is not
 * scroll-locked on `body` (that shifts the layout); `globals.css` contains
 * scrolling with `overscroll-behavior` instead.
 *
 * `Dialog` is the root (controlled with `open`/`onOpenChange`, or not),
 * `DialogTrigger` and `DialogClose` take a child with `asChild`, and
 * `DialogTitle` is the dialog's accessible name, placed where the content
 * wants its heading. Mark the element to focus on open with `data-autofocus`
 * (React's `autoFocus` runs before the dialog is shown). For a yes/no question use `ConfirmDialog` instead.
 */
const DialogContext = createContext<{ open: boolean; setOpen: (open: boolean) => void; titleId: string } | null>(null);

function useDialog() {
  const ctx = use(DialogContext);
  if (!ctx) throw new Error('Dialog parts must be inside a <Dialog>');
  return ctx;
}

export function Dialog({
  open: controlled,
  defaultOpen = false,
  onOpenChange,
  children,
}: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const [uncontrolled, setUncontrolled] = useState(defaultOpen);
  const open = controlled ?? uncontrolled;
  const titleId = useId();
  function setOpen(value: boolean) {
    if (controlled === undefined) setUncontrolled(value);
    onOpenChange?.(value);
  }
  return <DialogContext value={{ open, setOpen, titleId }}>{children}</DialogContext>;
}

type ButtonLike = React.ComponentProps<'button'> & { asChild?: boolean };

/** Opens the dialog. */
export function DialogTrigger({ asChild = false, onClick, ...props }: ButtonLike) {
  const { open, setOpen } = useDialog();
  const Comp = asChild ? Slot.Root : 'button';
  return (
    <Comp
      type={asChild ? undefined : 'button'}
      aria-haspopup="dialog"
      aria-expanded={open}
      {...props}
      onClick={(event: React.MouseEvent<HTMLButtonElement>) => {
        onClick?.(event);
        if (!event.defaultPrevented) setOpen(true);
      }}
    />
  );
}

/** Closes the dialog; runs its own `onClick` (or its child's) first. */
export function DialogClose({ asChild = false, onClick, ...props }: ButtonLike) {
  const { setOpen } = useDialog();
  const Comp = asChild ? Slot.Root : 'button';
  return (
    <Comp
      type={asChild ? undefined : 'button'}
      {...props}
      onClick={(event: React.MouseEvent<HTMLButtonElement>) => {
        onClick?.(event);
        if (!event.defaultPrevented) setOpen(false);
      }}
    />
  );
}

/** The dialog's heading and accessible name. Render one at a time. */
export function DialogTitle(props: React.ComponentProps<'h2'>) {
  const { titleId } = useDialog();
  return <h2 id={titleId} {...props} />;
}

/** Outside the dialog's box: the press landed on the `::backdrop`. */
function outside(event: React.PointerEvent<HTMLDialogElement>) {
  const r = event.currentTarget.getBoundingClientRect();
  return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
}

/**
 * The dialog's box: centred on a wide screen, a bottom sheet sliding up on a
 * phone (`narrow`) unless `sheet` is false. It sets no heading: place a
 * `DialogTitle` in it. `closedby="any"` (the default) also closes it on a
 * click outside; `"closerequest"` only on Escape and the buttons. Its
 * children are mounted only while it is open.
 */
export function DialogContent({
  className,
  children,
  ref,
  closedby = 'any',
  sheet = true,
  closeButton = true,
  onPointerDown,
  onPointerUp,
  ...props
}: React.ComponentProps<'dialog'> & {
  closedby?: 'any' | 'closerequest';
  sheet?: boolean;
  /** The × in the corner. */
  closeButton?: boolean;
}) {
  const { open, setOpen, titleId } = useDialog();
  const dialog = useRef<HTMLDialogElement | null>(null);
  const pressedOutside = useRef(false);
  // Safari has no `closedby` yet: close on a press and release both outside the box.
  const fallback = () => closedby === 'any' && !('closedBy' in HTMLDialogElement.prototype);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      // `showModal()` focuses the first focusable element; a `data-autofocus` one wins.
      d.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    } else if (!open && d.open) d.close();
  }, [open]);

  return (
    <dialog
      ref={(node) => {
        dialog.current = node;
        if (typeof ref === 'function') return ref(node);
        if (ref) ref.current = node;
      }}
      closedby={closedby}
      aria-labelledby={titleId}
      // Escape, the back gesture, a click outside: tell the root.
      onClose={() => open && setOpen(false)}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        pressedOutside.current = fallback() && outside(event);
      }}
      onPointerUp={(event) => {
        onPointerUp?.(event);
        if (pressedOutside.current && outside(event)) event.currentTarget.close();
        pressedOutside.current = false;
      }}
      // Rendered in place, not in a portal: `text-left` and `whitespace-normal` so it does not inherit a parent's
      // alignment, nor a table's `nowrap` (a dialog opened from a table cell, as on the admin board's invites).
      className={cn(
        'fixed top-1/2 left-1/2 m-0 max-h-[calc(100dvh-32px)] w-[min(440px,calc(100vw-32px))] max-w-none -translate-x-1/2 -translate-y-1/2 scroll-shade-y overflow-y-auto border border-frame [--shade-bg:var(--color-card)] p-6 text-left whitespace-normal font-sans text-sm text-ink shadow-lg outline-none backdrop:bg-ink/30',
        sheet &&
          'narrow:top-auto narrow:bottom-0 narrow:left-0 narrow:max-h-[92dvh] narrow:w-full narrow:translate-x-0 narrow:translate-y-0 narrow:animate-sheet-up narrow:rounded-t-2xl narrow:border-x-0 narrow:border-b-0 narrow:px-5 narrow:pb-[max(1.25rem,env(safe-area-inset-bottom))] motion-reduce:animate-none',
        className,
      )}
      {...props}
    >
      {open && (
        <>
          {children}
          {/* In the content's first 28px row (`h-7`), its glyph on the padding edge, level with a top-left Back. */}
          {closeButton && (
            <DialogClose
              aria-label="Close"
              className="absolute top-6 right-4.5 flex h-7 cursor-pointer items-center px-1.5 text-lg leading-none text-muted hover:text-ink narrow:right-3.5"
            >
              ×
            </DialogClose>
          )}
        </>
      )}
    </dialog>
  );
}
