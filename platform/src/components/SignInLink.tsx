'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { authHref } from '@/lib/return-to';

/**
 * A sign-in link from inside a page (the trade box, the comment form), back to
 * it afterwards. Takes every `Link` prop but `href`, so `<Button asChild>` can style it.
 */
export function SignInLink(props: Omit<React.ComponentProps<typeof Link>, 'href'>) {
  const here = usePathname();
  return <Link href={authHref('/sign-in', here)} {...props} />;
}
