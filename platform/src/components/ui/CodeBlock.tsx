import { cn } from './cn';

/**
 * Text to read or copy by hand (a prompt, a token), in the code face on a
 * highlight. `wrap` breaks a long text over lines instead of scrolling it;
 * `selectAll` selects all of it with one click or tap, for copying on a phone.
 */
export function CodeBlock({
  wrap = false,
  selectAll = false,
  className,
  ...props
}: React.ComponentProps<'pre'> & { wrap?: boolean; selectAll?: boolean }) {
  return (
    <pre
      className={cn(
        'bg-highlight px-2 py-1 text-left font-mono text-xs',
        // Shaded where it scrolls on (`globals.css`), on its own background.
        wrap ? 'break-words whitespace-pre-wrap' : 'scroll-shade-x overflow-x-auto [--shade-bg:var(--color-highlight)]',
        selectAll && 'select-all',
        className,
      )}
      {...props}
    />
  );
}
