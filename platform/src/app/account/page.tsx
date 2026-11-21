import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { formatMicro } from '@/lib/money';
import { viewerWithUserFromHeaders } from '@/server/auth';
import { MentionMail } from './MentionMail';
import { SignOutButton } from './SignOutButton';
import { Tokens } from './Tokens';

export const metadata: Metadata = { title: 'Account · proofexchange' };

export default async function AccountPage() {
  const viewer = await viewerWithUserFromHeaders(await headers());
  if (!viewer) redirect('/sign-in');
  const { account, user } = viewer;
  return (
    <main className="space-y-10">
      <section>
        <h1 className="text-3xl">{account.displayName}</h1>
        <p className="mt-1 font-mono text-sm text-muted">@{account.handle}</p>
        <dl className="mt-6 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 font-sans text-sm">
          <dt className="text-muted">Balance</dt>
          <dd className="font-mono">{formatMicro(account.balanceMicro)} credits</dd>
          <dt className="text-muted">Email</dt>
          <dd>{user.email}</dd>
          <dt className="text-muted">Signed in with</dt>
          <dd>GitHub ({user.name})</dd>
        </dl>
      </section>

      <section>
        <h2 className="text-xl">Email</h2>
        <MentionMail initial={account.mentionMailOptIn} />
      </section>

      <section>
        <h2 className="text-xl">API tokens</h2>
        <Tokens />
      </section>

      <section>
        <SignOutButton />
      </section>
    </main>
  );
}
