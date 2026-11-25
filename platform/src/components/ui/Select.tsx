'use client';

import { cn } from './cn';

/**
 * A short list of choices, such as a sort order: a native `<select>` in the
 * kit's look. Native rather than Radix's Select, as `Dialog` is native: it
 * posts with a plain GET form, so it works without JavaScript, and phones show
 * their own picker. `submitOnChange` submits its form (its `form` attribute's,
 * when it sits outside) as soon as the choice changes.
 */
export function Select({
  className,
  submitOnChange = false,
  onChange,
  ...props
}: React.ComponentProps<'select'> & { submitOnChange?: boolean }) {
  return (
    <select
      className={cn(
        'border border-rule-strong bg-white py-[3px] pr-1 pl-1.5 font-sans text-[13px] text-ink focus:border-ink focus:outline-none disabled:opacity-50',
        className,
      )}
      onChange={(e) => {
        onChange?.(e);
        if (submitOnChange) e.currentTarget.form?.requestSubmit();
      }}
      {...props}
    />
  );
}
