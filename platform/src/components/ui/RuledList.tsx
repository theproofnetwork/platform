import { cn } from './cn';

/** A list with a rule above, between and below its items (the markets, the tokens). Items are plain `<li>`s. */
export function RuledList({ className, ...props }: React.ComponentProps<'ul'>) {
  return <ul className={cn('divide-y divide-rule border-y border-rule', className)} {...props} />;
}
