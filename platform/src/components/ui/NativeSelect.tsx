'use client';

import { useState } from 'react';
import { cn } from './cn';

/**
 * Whether a `<select>`'s change should submit its form now or wait for Enter:
 * the decision behind `submitOnChange`, apart from the DOM so it can be tested.
 *
 * A change that happens while a key is being handled (in its default action,
 * before the next task) was made in the closed select, by the arrow keys or by
 * typing: Chrome on Windows and Linux changes the value on every arrow key, and
 * submitting each would reload the page under the person still choosing (WCAG
 * 3.2.2). It waits for Enter. Any other change was made in the opened list of
 * choices (with the pointer, or with the keys after Space, Alt+Down or, on macOS,
 * an arrow key opened it; the page sees no keys then) or by the pointer: a
 * choice, which submits.
 */
export function choiceTracker(nextTask: (run: () => void) => void = (run) => setTimeout(run, 0)) {
  let inKey = false;
  let pending = false;
  return {
    /** A key went down on the select; `true` when it is the Enter that confirms a waiting choice. */
    keydown(key: string): boolean {
      if (key === 'Enter' && pending) {
        pending = false;
        return true;
      }
      inKey = true;
      nextTask(() => {
        inKey = false;
      });
      return false;
    },
    /** The value changed; `true` when that submits now. */
    change(): boolean {
      pending = inKey;
      return !inKey;
    },
  };
}

/**
 * A short list of choices, such as a sort order: a native `<select>` in the
 * kit's look. Native rather than Radix's (`Select`), as `Dialog` is native: it
 * posts with a plain GET form, so it works without JavaScript, and phones show
 * their own picker.
 *
 * `submitOnChange` submits its form (its `form` attribute's, when it sits
 * outside) when a choice is made, and waits for Enter (or the form's own button)
 * after a change made with the keys in the closed select ({@link choiceTracker}).
 */
export function NativeSelect({
  className,
  submitOnChange = false,
  onChange,
  onKeyDown,
  ...props
}: React.ComponentProps<'select'> & { submitOnChange?: boolean }) {
  const [tracker] = useState(() => choiceTracker());
  return (
    <select
      className={cn(
        'border border-rule-strong bg-white py-[3px] pr-1 pl-1.5 font-sans text-[13px] text-ink focus:border-ink focus:outline-none disabled:opacity-50',
        className,
      )}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (tracker.keydown(e.key) && submitOnChange) {
          e.preventDefault();
          e.currentTarget.form?.requestSubmit();
        }
      }}
      onChange={(e) => {
        onChange?.(e);
        if (tracker.change() && submitOnChange) e.currentTarget.form?.requestSubmit();
      }}
      {...props}
    />
  );
}
