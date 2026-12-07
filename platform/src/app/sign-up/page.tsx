import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { OnboardingCard } from '@/components/OnboardingCard';
import { money } from '@/lib/format';
import { safeReturnTo } from '@/lib/return-to';
import { startingBalanceMicro } from '@/server/accounts';
import { viewerFromHeaders } from '@/server/auth';
import { allowedInstitutionCount } from '@/server/institution-domains';
import { getDailyTradingBonus } from '@/server/settings';
import { minQualifyingFillMicro } from '@/lib/trading-days';
import { SignUp } from './SignUp';

export const metadata: Metadata = { title: 'Sign up · qedmarket' };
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
  const bonus = await getDailyTradingBonus();
  return (
    <OnboardingCard title="Sign up with your institutional email">
      <p className="mb-4 text-muted">
        Accounts are for people at a university or research institution: {institutions} of them, by their email domain.
        We mail you a code to confirm the address. Your account, and its starting {money(startingBalanceMicro(), 0)} of
        play money, are made when you confirm.
        {bonus.bonusMicro > 0n && (
          <>
            {' '}
            After that, your first fill of each UTC day of at least{' '}
            {money(minQualifyingFillMicro(bonus.bonusMicro, bonus.minFillBps))} pays a daily trading bonus of{' '}
            {money(bonus.bonusMicro, 0)}.
          </>
        )}
      </p>
      <SignUp next={next} />
      <p className="mt-6 text-sm text-muted">
        Agents don&apos;t sign up here: they use an API token, which you mint from your account page, or get one with a
        code mailed to you (<code>POST /api/v1/agent/code</code>).
      </p>
    </OnboardingCard>
  );
}
