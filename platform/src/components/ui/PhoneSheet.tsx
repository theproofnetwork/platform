'use client';

import { X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from './Button';
import { cn } from './cn';

/**
 * A panel that is in the page as it is on a screen of 640 px and more, and on a phone is a sheet from the bottom
 * (#333): out of the way until a bar fixed at the bottom of the screen, with the one action in reach of a thumb, opens
 * it. The children stay mounted the whole time (the amount typed in a form is kept when the sheet is closed), and are
 * hidden with CSS, so nothing here changes the page on a wider screen. Escape and the backdrop close it, and the focus
 * goes into the sheet when it opens and back to the bar's button when it closes.
 *
 * `bar` is what the bar says beside its button (the price, say); `action` names the button, `title` the sheet.
 */
export function PhoneSheet({
  title,
  action,
  bar,
  children,
}: {
  title: string;
  action: string;
  bar?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      opener.current?.focus();
    };
    document.addEventListener('keydown', close);
    panel.current?.focus();
    return () => document.removeEventListener('keydown', close);
  }, [open]);

  function shut() {
    setOpen(false);
    opener.current?.focus();
  }

  return (
    <>
      <div
        ref={panel}
        id={id}
        tabIndex={-1}
        className={cn(
          'focus:outline-none',
          open
            ? 'max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:z-50 max-sm:max-h-[90dvh] max-sm:overflow-y-auto max-sm:overscroll-contain max-sm:bg-card max-sm:shadow-[0_-6px_24px_rgba(0,0,0,0.2)]'
            : 'max-sm:hidden',
        )}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-rule bg-card px-5 py-1 font-serif text-lg sm:hidden">
          {title}
          <Button
            type="button"
            variant="ghost"
            size="text"
            aria-label={`Close ${title.toLowerCase()}`}
            onClick={shut}
            className="-mr-3 p-3"
          >
            <X aria-hidden="true" strokeWidth={1.5} className="size-5" />
          </Button>
        </div>
        {children}
      </div>
      {open && <div aria-hidden="true" onClick={shut} className="fixed inset-0 z-40 bg-ink/40 sm:hidden" />}
      <div
        className={cn(
          'fixed inset-x-0 bottom-0 z-30 flex items-center justify-between gap-4 border-t border-rule bg-card px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:hidden',
          open && 'hidden',
        )}
      >
        <div className="min-w-0 font-mono text-[13px] leading-snug whitespace-nowrap text-subtle">{bar}</div>
        <Button
          ref={opener}
          type="button"
          size="text"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(true)}
          className="shrink-0 px-8 py-3 font-sans text-[15px] leading-[normal]"
        >
          {action}
        </Button>
      </div>
    </>
  );
}
