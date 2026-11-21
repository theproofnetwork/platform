'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { authHref } from '@/lib/return-to';

/** A sign-in link from inside a page (the trade box, the comment form), back to it afterwards. */
export function SignInLink({ className, children }: { className?: string; children: React.ReactNode }) {
  const here = usePathname();
  return (
    <Link href={authHref('/sign-in', here)} className={className}>
      {children}
    </Link>
  );
}
