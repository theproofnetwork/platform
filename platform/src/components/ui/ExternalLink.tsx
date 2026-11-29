import { cn } from './cn';

/** A plain https URL, safe to put in a link. */
const PLAIN_HTTPS = /^https:\/\/[^\s<>"']+$/;

/**
 * A link off the site, opened in a new tab without a referrer or a handle on
 * this one. Anything but a plain https URL is shown as text, not linked: the
 * hrefs come from locators people typed.
 */
export function ExternalLink({ href, className, children, ...props }: React.ComponentProps<'a'> & { href: string }) {
  if (!PLAIN_HTTPS.test(href)) return <span className={className}>{children}</span>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={cn('underline', className)} {...props}>
      {children}
    </a>
  );
}
