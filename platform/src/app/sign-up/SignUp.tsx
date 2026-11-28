'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { SignUpEmail } from '@/components/SignUpEmail';
import { Fine } from '@/components/ui';
import { rememberPending } from '@/lib/pending-confirmation';
import { authHref, VERIFY_EMAIL } from '@/lib/return-to';

/** The institutional email, then on to `/verify-email`, where the mailed code is typed. */
export function SignUp({ next }: { next: string }) {
  const router = useRouter();
  return (
    <SignUpEmail
      next={next}
      autoFocus
      submit="Send confirmation"
      onSent={(address) => {
        rememberPending({ email: address, next });
        router.push(authHref(VERIFY_EMAIL, next, { email: address }));
      }}
      footer={
        <>
          <Fine className="text-muted">
            By signing up you agree to the{' '}
            <Link href="/terms" className="underline underline-offset-2">
              Terms
            </Link>{' '}
            and the{' '}
            <Link href="/privacy" className="underline underline-offset-2">
              Privacy notice
            </Link>
            .
          </Fine>
          <Fine>
            Already have an account? <Link href={authHref('/sign-in', next)}>Sign in</Link>.
          </Fine>
        </>
      }
    />
  );
}
