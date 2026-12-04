import type { Metadata } from 'next';
import Link from 'next/link';
import { day } from '@/lib/format';

export const metadata: Metadata = { title: 'Account deleted · qedmarket', robots: { index: false } };
export const dynamic = 'force-dynamic';

/**
 * Where a person lands after asking to delete their account (#360). No sign-in needed (the session is gone): it says
 * when the account is deleted, and that signing in again before then keeps it. The date is read from the address and
 * only shown when it is a date; it decides nothing.
 */
export default async function AccountDeletedPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { on } = await searchParams;
  const when = typeof on === 'string' ? new Date(on) : null;
  const shown = when && !Number.isNaN(when.getTime()) ? day(when) : null;
  return (
    <main className="mx-auto max-w-[420px] py-8">
      <h1 className="text-2xl">Your account is disabled</h1>
      <p className="mt-3 text-muted">
        {shown ? `It will be deleted on ${shown}. ` : 'It will be deleted in a few days. '}
        To keep it, sign in again before then: that cancels the deletion.
      </p>
      <p className="mt-3 text-muted">
        After that, your name, email address and institution are gone; your cash and positions stay on the account,
        frozen, and what you wrote and published stays as &ldquo;Deleted user&rdquo;. The{' '}
        <Link href="/privacy" className="underline">
          privacy page
        </Link>{' '}
        has the details.
      </p>
      <p className="mt-6">
        <Link href="/sign-in" className="underline">
          Sign in again
        </Link>
      </p>
    </main>
  );
}
