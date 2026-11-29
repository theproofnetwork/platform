import { redirect } from 'next/navigation';
import { OnboardingCard } from '@/components/OnboardingCard';
import { TermsNotice } from '@/components/TermsNotice';
import { Button } from '@/components/ui';
import { MAIL_LINK_TARGETS, type MailLinkTarget } from '@/lib/links';

export const dynamic = 'force-dynamic';

const COPY: Record<MailLinkTarget, { title: string; button: string; terms: string }> = {
  'magic-link': {
    title: 'Sign in',
    button: 'Continue',
    terms: 'If this address has no account yet, continuing makes one, and by continuing',
  },
  confirm: {
    title: 'Confirm your address',
    button: 'Confirm and sign in',
    terms: 'If this address has no account yet, confirming makes one, and by confirming',
  },
};

/**
 * Where a mailed sign-in or confirmation link lands (`lib/links.ts`
 * `mailLinkUrl`). Opening it spends nothing: the sign-in is the button, a
 * GET form to the Better Auth route `?to=` names (a sign-in link without
 * one predates it), with Better Auth's query passed on unchanged. A mail
 * scanner fetching the link never submits it. Either may make an account,
 * so the button says that doing so is agreeing to the terms (#103).
 */
export default async function SignInLink({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const to: MailLinkTarget = params.to === 'confirm' ? 'confirm' : 'magic-link';
  if (typeof params.token !== 'string') redirect('/sign-in');
  const target = MAIL_LINK_TARGETS[to];
  return (
    <OnboardingCard title={COPY[to].title}>
      <form method="get" action={target.action}>
        {target.query.map((key) =>
          typeof params[key] === 'string' ? <input key={key} type="hidden" name={key} value={params[key]} /> : null,
        )}
        <Button>{COPY[to].button}</Button>
        <TermsNotice lead={COPY[to].terms} />
      </form>
    </OnboardingCard>
  );
}
