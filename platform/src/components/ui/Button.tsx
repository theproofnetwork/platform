'use client';

import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import { cn } from './cn';

const button = cva('cursor-pointer text-center hover:no-underline disabled:cursor-default disabled:opacity-50', {
  variants: {
    variant: {
      /** The page's one main action: ink, or an outcome's colour through `className` (`OUTCOME[x].strong`). */
      primary: 'bg-ink font-semibold text-white',
      /** The quieter second choice beside a primary. */
      secondary: 'bg-rule-soft font-semibold text-ink',
      /** Framed in ink, filled on hover: a standalone action outside a form (the navbar's "Sign in"). */
      outline: 'border border-ink text-ink hover:bg-ink hover:text-bg',
      /** Framed in a light rule: small utility actions (Copy, Sign out). */
      subtle: 'border border-rule text-ink hover:border-ink',
      /** No frame, padded like a button: secondary actions in a row of buttons (Cancel, Preview). */
      ghost: 'text-subtle hover:text-ink',
      /** Accent text: an action that reads like a link. */
      link: 'text-accent hover:underline',
      /** Muted text: a minor action in passing (Done, Forgot your password?, ← Back). */
      quiet: 'text-muted hover:text-ink hover:underline',
    },
    // The boxed sizes are 40 px tall on a phone (max-sm:py-3), for a thumb (#333).
    size: {
      /** Full width, under the field above it: a form's action. */
      block: 'mt-2 block w-full p-2 font-sans text-sm leading-[normal] max-sm:py-3',
      /** Full width and tall: the one action of a panel built around it (the trade box's Trade). */
      lg: 'block w-full px-3 py-3 font-sans text-[15px] leading-[normal]',
      md: 'px-3 py-1.5 font-sans text-sm leading-[normal] max-sm:py-3',
      sm: 'px-2 py-1 font-sans text-sm leading-[normal] max-sm:py-3',
      /** No box of its own: takes the surrounding text's font, for `link` and `quiet`. */
      text: '',
    },
  },
  defaultVariants: { variant: 'primary' },
});

export type ButtonProps = React.ComponentProps<'button'> &
  VariantProps<typeof button> & {
    /** Render the one child (a `<Link>`, an `<a>`) with the button's look instead of a `<button>`. */
    asChild?: boolean;
  };

/**
 * Every clickable action. `size` defaults to `block` for the boxed variants
 * and `text` for `link` and `quiet`. With `asChild` it styles its child, so a
 * link that looks like a button stays a link: `<Button asChild><Link …/></Button>`.
 */
export function Button({ variant, size, asChild = false, className, ...props }: ButtonProps) {
  const Comp = asChild ? Slot.Root : 'button';
  const resolved = size ?? (variant === 'link' || variant === 'quiet' ? 'text' : 'block');
  return <Comp className={cn(button({ variant, size: resolved }), className)} {...props} />;
}
