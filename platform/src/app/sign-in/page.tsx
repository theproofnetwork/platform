import type { Metadata } from 'next';
import Link from 'next/link';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { Fine, Note } from '@/components/ui';
import { ContactText } from '@/components/ContactText';
import { linkErrorMessage } from '@/lib/link-errors';
import { authHref, safeReturnTo } from '@/lib/return-to';
import { viewerFromHeaders } from '@/server/auth';
import { SignInForm } from './SignInForm';

export const metadata: Metadata = { title: 'Sign in · qedmarket' };
export const dynamic = 'force-dynamic';

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const next = safeReturnTo(params.next);
  // A link from one of our mails that did not work (`lib/link-errors.ts`).
  const linkError = linkErrorMessage(params.error);
  // Already signed in: on to where signing in would have gone, or the account page.
  if (await viewerFromHeaders(await headers())) redirect(next === '/' ? '/account' : next);
  return (
    <main className="mx-auto max-w-[360px] py-8">
      <h1 className="text-2xl">Sign in</h1>
      <Fine className="mb-3">
        New here? <Link href={authHref('/sign-up', next)}>Sign up with your institutional email</Link>.
      </Fine>
      {linkError && (
        <Note ok={false} className="mb-3">
          <ContactText text={linkError} />
        </Note>
      )}
      <SignInForm next={next} />
    </main>
  );
}
