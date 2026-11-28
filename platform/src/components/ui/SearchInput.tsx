'use client';

import { X } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, type FormEvent } from 'react';
import { Input } from './Input';
import { cn } from './cn';

/** How long typing has to pause before a live search runs. */
const PAUSE_MS = 350;

/**
 * A search box (`Input` with `type="search"`) with a clear button of its own (#78). From acceptodds.
 *
 * - Without `live`, it searches when its form is submitted (Enter); clearing it submits the form, so the results follow.
 * - `live="navigate"`: a plain GET form whose results the server renders. Each pause in typing replaces the page's
 *   address with the form's fields, without a reload, so the box keeps the focus and what is typed.
 * - `live="submit"`: a form with a submit handler of its own; each pause in typing submits it.
 */
export function SearchInput({
  className,
  live,
  ...props
}: Omit<React.ComponentProps<'input'>, 'type' | 'onInput'> & { live?: 'navigate' | 'submit' }) {
  const ref = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const router = useRouter();
  const pathname = usePathname();
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const run = () => {
    const form = ref.current?.form;
    if (!form) return;
    if (live !== 'navigate') return form.requestSubmit();
    const params = new URLSearchParams();
    for (const [k, v] of new FormData(form)) if (typeof v === 'string' && v !== '') params.set(k, v);
    const action = new URL(form.action || pathname, location.href).pathname;
    const s = params.toString();
    router.replace(s ? `${action}?${s}` : action, { scroll: false });
  };

  function onInput(e: FormEvent<HTMLInputElement>) {
    const input = e.currentTarget;
    const native = e.nativeEvent as Partial<InputEvent>;
    if (timer.current) clearTimeout(timer.current);
    if (live) timer.current = setTimeout(run, PAUSE_MS);
    // Emptied by the browser's own clear (an input event without an `inputType`): search at once.
    else if (input.value === '' && !native.inputType) input.form?.requestSubmit();
  }

  function clear() {
    const input = ref.current;
    if (!input) return;
    // Through the native setter and an input event, so a controlled box's `onChange` sees it too.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    // Without `live`, that event already submitted the form (`onInput`); a live search runs now, not after a pause.
    if (!live) return;
    if (timer.current) clearTimeout(timer.current);
    setTimeout(run, 0);
  }

  return (
    <div className={cn('relative min-w-0 flex-1', className)}>
      <Input
        {...props}
        ref={ref}
        type="search"
        onInput={onInput}
        className="w-full pr-8 [&::-webkit-search-cancel-button]:appearance-none"
      />
      <button
        type="button"
        aria-label="Clear the search"
        onClick={clear}
        className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer p-1 text-faint hover:text-ink"
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}
