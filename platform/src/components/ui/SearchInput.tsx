'use client';

import { X } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, type FormEvent } from 'react';
import { Input } from './Input';
import { cn } from './cn';

/** How long typing has to pause before a live search runs. */
const PAUSE_MS = 350;

/**
 * A live search that moves to another page (the dashboard's, to the markets page) leaves what is typed here, so the
 * box there takes the focus and the text, keystrokes made during the move included.
 */
const HANDOFF_KEY = 'search-handoff';

/** A handoff older than this is left from a move that never arrived, and ignored. */
const HANDOFF_MS = 10_000;

function readHandoff(): { name: string; value: string } | null {
  try {
    const raw = sessionStorage.getItem(HANDOFF_KEY);
    const handoff = raw ? (JSON.parse(raw) as { name: string; value: string; at: number }) : null;
    return handoff && Date.now() - handoff.at < HANDOFF_MS ? handoff : null;
  } catch {
    return null;
  }
}

function writeHandoff(handoff: { name: string; value: string } | null) {
  try {
    if (handoff) sessionStorage.setItem(HANDOFF_KEY, JSON.stringify({ ...handoff, at: Date.now() }));
    else sessionStorage.removeItem(HANDOFF_KEY);
  } catch {
    // No storage: the move still happens, only the focus stays behind.
  }
}

/**
 * A search box (`Input` with `type="search"`) with a clear button of its own (#78). From acceptodds.
 *
 * - Without `live`, it searches when its form is submitted (Enter); clearing it submits the form, so the results follow.
 * - `live="navigate"`: a plain GET form whose results the server renders. Each pause in typing replaces the page's
 *   address with the form's fields, without a reload, so the box keeps the focus and what is typed. A form whose
 *   action is another page goes there instead (a new history entry), and that page's box takes over the typing.
 * - `live="submit"`: a form with a submit handler of its own; each pause in typing submits it.
 */
export function SearchInput({
  className,
  live,
  ...props
}: Omit<React.ComponentProps<'input'>, 'type' | 'onInput'> & { live?: 'navigate' | 'submit' }) {
  const ref = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // This box's text is moving to another page's box.
  const handingOff = useRef(false);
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
    const url = s ? `${action}?${s}` : action;
    if (action === pathname) return router.replace(url, { scroll: false });
    // Another page's search: only for something to search, so clearing an empty box stays here.
    if (!props.name || !ref.current || ref.current.value.trim() === '') return;
    handingOff.current = true;
    writeHandoff({ name: props.name, value: ref.current.value });
    router.push(url);
  };

  // Arrived from another page's box: take the focus, and what was typed while the page changed.
  useEffect(() => {
    const input = ref.current;
    const handoff = readHandoff();
    if (!input || !handoff || handoff.name !== props.name) return;
    writeHandoff(null);
    input.focus();
    if (handoff.value !== input.value) {
      input.value = handoff.value;
      if (live) timer.current = setTimeout(run, PAUSE_MS);
    }
    input.setSelectionRange(input.value.length, input.value.length);
    // Once, on arriving.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function onInput(e: FormEvent<HTMLInputElement>) {
    const input = e.currentTarget;
    const native = e.nativeEvent as Partial<InputEvent>;
    if (timer.current) clearTimeout(timer.current);
    // Still typing here while the page moves: the next page's box takes this text.
    if (handingOff.current && props.name) writeHandoff({ name: props.name, value: input.value });
    else if (live) timer.current = setTimeout(run, PAUSE_MS);
    // Emptied by the browser's own clear (an input event without an `inputType`): search at once.
    if (!live && input.value === '' && !native.inputType) input.form?.requestSubmit();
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
        className="w-full pr-8 max-sm:pr-10 [&::-webkit-search-cancel-button]:appearance-none"
      />
      <button
        type="button"
        aria-label="Clear the search"
        onClick={clear}
        className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer p-1 text-faint hover:text-ink max-sm:p-2.5"
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}
