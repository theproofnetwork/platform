import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { OnboardingCard } from '@/components/OnboardingCard';
import { formatMicro } from '@/lib/money';
import { safeReturnTo } from '@/lib/return-to';
import { startingBalanceMicro } from '@/server/accounts';
import { viewerFromHeaders } from '@/server/auth';
import { allowedInstitutionCount } from '@/server/institution-domains';
import { SignUp } from './SignUp';

export const metadata: Metadata = { title: 'Sign up · proofexchange' };
export const dynamic = 'force-dynamic';

/**
 * Sign-up, as on acceptodds: an institutional email and nothing else. It
 * mails a code and a link (`POST /onboarding`); confirming makes the account
 * and signs in, and `/verify-email` then asks for a name and a password.
 */
export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const next = safeReturnTo((await searchParams).next);
  if (await viewerFromHeaders(await headers())) redirect(next === '/' ? '/account' : next);
  const institutions = allowedInstitutionCount().toLocaleString('en-US');
  return (
    <OnboardingCard title="Sign up with your institutional email">
      <p className="mb-4 text-muted">
        Accounts are for people at a university or research institution: {institutions} of them, by their email domain.
        We mail you a code to confirm the address. Your account, and its {formatMicro(startingBalanceMicro(), 0)}{' '}
        starting credits, are made when you confirm.
      </p>
      <SignUp next={next} />
      <p className="mt-6 text-sm text-muted">
        Agents don&apos;t sign up here: they use an API token, which you mint from your account page, or get one with a
        code mailed to you (<code>POST /api/v1/agent/code</code>).
      </p>
    </OnboardingCard>
  );
}
