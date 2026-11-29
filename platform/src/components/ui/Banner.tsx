import { cn } from './cn';

/**
 * A strip across the top of every page, above the navigation, for something
 * the signed-in person should act on: confirming their address
 * (`ConfirmBanner`), agreeing to new terms (`TermsBanner`). Text, links and
 * buttons sit in one wrapping row.
 */
export function Banner({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      role="region"
      className={cn(
        'flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-rule bg-highlight px-4 py-2 font-sans text-[13px] sm:px-6',
        className,
      )}
      {...props}
    />
  );
}
