import { cn } from './cn';

/*
 * The text styles the UI repeats. Headings are set like a paper's: serif
 * small caps, not bold.
 */

const smallCaps = 'font-serif leading-snug font-normal [font-variant-caps:small-caps] text-ink';

/** A section's heading on a page ("Recent trades", "Discussion"). */
export function SectionHeading({
  as: Tag = 'h3',
  className,
  ...props
}: React.ComponentProps<'h3'> & { as?: 'h2' | 'h3' }) {
  return <Tag className={cn(smallCaps, 'text-lg', className)} {...props} />;
}

/** A panel's heading, smaller than a section's. */
export function BoxHeading({ className, ...props }: React.ComponentProps<'h3'>) {
  return <h3 className={cn(smallCaps, 'mb-2 text-[15px]', className)} {...props} />;
}

/** Small print under a control: what it does, what to expect. */
export function Fine({
  as: Tag = 'p',
  className,
  ...props
}: React.ComponentProps<'p'> & { as?: 'p' | 'div' | 'span' }) {
  return <Tag className={cn('mt-1.5 text-xs text-faint', className)} {...props} />;
}

/** A figure's caption, under it: "<b>Figure N.</b> …". */
export function Caption({ className, ...props }: React.ComponentProps<'div'>) {
  return <div className={cn('mt-1 text-[13px] text-subtle', className)} {...props} />;
}

/** What a list says when it has nothing in it ("No trades yet."). */
export function EmptyState({ className, ...props }: React.ComponentProps<'div'>) {
  return <div className={cn('py-7.5 text-muted italic', className)} {...props} />;
}
