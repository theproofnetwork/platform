'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useSyncExternalStore } from 'react';
import { authHref, returnHere } from '@/lib/return-to';

const noSubscribe = () => () => {};
const search = () => window.location.search;

/**
 * A link to sign in (or with `page`, to sign up) that comes back to the page
 * it was clicked on, its query included (#140's review): the navbar's, the
 * trade box's, the comment form's. `params` are added to that page's query
 * on the way back: what the person had started (#92), for the page to fill
 * in again, never to do. Read from the address when clicked, so a query a
 * page set since (`?market=`) is kept. Takes every other `Link` prop but
 * `href`, so `<Button asChild>` can style it.
 */
export function SignInLink({
  page = '/sign-in',
  params,
  onClick,
  ...props
}: Omit<React.ComponentProps<typeof Link>, 'href'> & {
  page?: '/sign-in' | '/sign-up';
  params?: Record<string, string | null>;
}) {
  const router = useRouter();
  const pathname = usePathname();
  // The query as the server can't know it: empty while rendering there and hydrating.
  const query = useSyncExternalStore(noSubscribe, search, () => '');
  const target = (here: string) => authHref(page, returnHere(here, params));
  return (
    <Link
      href={target(pathname + query)}
      onClick={(e) => {
        onClick?.(e);
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        router.push(target(window.location.pathname + window.location.search));
      }}
      {...props}
    />
  );
}
