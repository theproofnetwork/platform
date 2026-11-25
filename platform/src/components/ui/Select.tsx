'use client';

import { useRef } from 'react';
import { cn } from './cn';

/**
 * A short list of choices, such as a sort order: a native `<select>` in the
 * kit's look. Native rather than Radix's Select, as `Dialog` is native: it
 * posts with a plain GET form, so it works without JavaScript, and phones show
 * their own picker.
 *
 * `submitOnChange` submits its form (its `form` attribute's, when it sits
 * outside) when a choice is made with the pointer, or confirmed with Enter.
 * A choice moved to with the arrow keys waits for Enter (or the form's own
 * button): Chrome on Windows and Linux fires `change` on every arrow key in a
 * closed select, and submitting on each would reload the page under the
 * person still choosing (WCAG 3.2.2).
 */
export function Select({
  className,
  submitOnChange = false,
  onChange,
  onKeyDown,
  onPointerDown,
  ...props
}: React.ComponentProps<'select'> & { submitOnChange?: boolean }) {
  const byKeys = useRef(false);
  const pending = useRef(false);
  return (
    <select
      className={cn(
        'border border-rule-strong bg-white py-[3px] pr-1 pl-1.5 font-sans text-[13px] text-ink focus:border-ink focus:outline-none disabled:opacity-50',
        className,
      )}
      onPointerDown={(e) => {
        byKeys.current = false;
        onPointerDown?.(e);
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.key === 'Enter' && pending.current) {
          e.preventDefault();
          pending.current = false;
          e.currentTarget.form?.requestSubmit();
          return;
        }
        byKeys.current = e.key !== 'Enter';
      }}
      onChange={(e) => {
        onChange?.(e);
        if (!submitOnChange) return;
        if (byKeys.current) pending.current = true;
        else e.currentTarget.form?.requestSubmit();
      }}
      {...props}
    />
  );
}
