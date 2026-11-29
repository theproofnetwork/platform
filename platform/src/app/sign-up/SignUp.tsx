'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { SignUpEmail } from '@/components/SignUpEmail';
import { TermsNotice } from '@/components/TermsNotice';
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
          <TermsNotice lead="By signing up" />
          <Fine>
            Already have an account? <Link href={authHref('/sign-in', next)}>Sign in</Link>.
          </Fine>
        </>
      }
    />
  );
}
