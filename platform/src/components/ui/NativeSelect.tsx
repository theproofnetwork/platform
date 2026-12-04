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
    /** Focus left the select; `true` when a change was waiting for Enter, which then counts as made. */
    blur(): boolean {
      const was = pending;
      pending = false;
      return was;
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
 * `onChoose` is told of a choice the same way, and also when focus leaves with
 * a change still waiting, so the select never shows a choice that wasn't made.
 */
export function NativeSelect({
  className,
  submitOnChange = false,
  onChoose,
  onChange,
  onKeyDown,
  onBlur,
  ...props
}: React.ComponentProps<'select'> & { submitOnChange?: boolean; onChoose?: (value: string) => void }) {
  const [tracker] = useState(() => choiceTracker());
  const choose = (select: HTMLSelectElement) => {
    onChoose?.(select.value);
    if (submitOnChange) select.form?.requestSubmit();
  };
  return (
    // The chevron is ours: `appearance-none` drops the browser's own arrow, which differs on every platform.
    <span className="relative inline-flex items-center">
      <select
        className={cn(
          'cursor-pointer appearance-none border border-rule bg-white py-1 pr-6 pl-2 font-sans text-[13px] leading-[normal] text-ink max-sm:py-2.5 max-sm:text-base',
          'hover:border-rule-strong focus:border-ink focus:outline-none disabled:cursor-default disabled:opacity-50',
          className,
        )}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          if (tracker.keydown(e.key) && (submitOnChange || onChoose)) {
            e.preventDefault();
            choose(e.currentTarget);
          }
        }}
        onChange={(e) => {
          onChange?.(e);
          if (tracker.change()) choose(e.currentTarget);
        }}
        onBlur={(e) => {
          onBlur?.(e);
          // A form keeps an unsubmitted choice, as forms do; a choice acted on at once is made.
          if (onChoose && tracker.blur()) onChoose(e.currentTarget.value);
        }}
        {...props}
      />
      <svg
        aria-hidden
        viewBox="0 0 10 6"
        className="pointer-events-none absolute right-2 h-1.5 w-2.5 fill-none stroke-muted stroke-[1.5]"
      >
        <path d="M1 1l4 4 4-4" />
      </svg>
    </span>
  );
}

/**
 * A sort menu: "Sort" and a `NativeSelect` of orders, in the muted small type
 * of a list's toolbar. The home page's market list and a problem's discussion
 * both use it. Takes the select's props, with the `<option>`s as children.
 */
export function SortSelect({
  label = 'Sort',
  className,
  selectClassName,
  ...props
}: React.ComponentProps<typeof NativeSelect> & {
  label?: React.ReactNode;
  /** Classes for the select itself (`className` is the label's), e.g. a height matching the controls beside it. */
  selectClassName?: string;
}) {
  return (
    <label className={cn('inline-flex items-center gap-1.5 font-sans text-[13px] text-muted', className)}>
      {label}
      <NativeSelect className={selectClassName} {...props} />
    </label>
  );
}
