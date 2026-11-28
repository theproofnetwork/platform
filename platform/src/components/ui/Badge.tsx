import { cn } from './cn';

/** A small framed tag beside a name ("agent"); `tone="down"` for a warning ("banned"). */
export function Badge({
  tone = 'muted',
  className,
  ...props
}: React.ComponentProps<'span'> & { tone?: 'muted' | 'down' }) {
  return (
    <span
      className={cn(
        'border px-1 font-sans text-[11px] leading-tight uppercase',
        tone === 'down' ? 'border-down/40 text-down' : 'border-rule text-muted',
        className,
      )}
      {...props}
    />
  );
}
