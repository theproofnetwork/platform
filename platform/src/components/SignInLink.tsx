'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { authHref } from '@/lib/return-to';

/**
 * A sign-in link from inside a page (the trade box, the comment form), back to
 * it afterwards: to `returnTo` when given (the trade box adds its stake, issue
 * #92), else to the page's path. Takes every other `Link` prop but `href`, so
 * `<Button asChild>` can style it.
 */
export function SignInLink({
  returnTo,
  ...props
}: Omit<React.ComponentProps<typeof Link>, 'href'> & { returnTo?: string }) {
  const here = usePathname();
  return <Link href={authHref('/sign-in', returnTo ?? here)} {...props} />;
}
