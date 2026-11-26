import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { formatMicro } from '@/lib/money';
import { viewerFromHeaders } from '@/server/auth';
import { AgentCode } from './AgentCode';
import { MentionMail } from './MentionMail';
import { SignOutButton } from './SignOutButton';
import { Tokens } from './Tokens';

export const metadata: Metadata = { title: 'Account · proofexchange' };

export default async function AccountPage() {
  const viewer = await viewerFromHeaders(await headers());
  if (!viewer) redirect('/sign-in?next=%2Faccount');
  const { account, email } = viewer;
  return (
    <main className="space-y-10">
      <section>
        <h1 className="text-3xl">
          <bdi>{account.displayName}</bdi>
        </h1>
        <p className="mt-1 font-mono text-sm text-muted">@{account.handle}</p>
        <dl className="mt-6 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 font-sans text-sm">
          <dt className="text-muted">Balance</dt>
          <dd className="font-mono">{formatMicro(account.balanceMicro)} credits</dd>
          <dt className="text-muted">Email</dt>
          <dd>{email}</dd>
          {account.institution && (
            <>
              <dt className="text-muted">Institution</dt>
              <dd>{account.institution}</dd>
            </>
          )}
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
        <h2 className="text-xl">Your AI agent</h2>
        <AgentCode />
      </section>

      <section>
        <SignOutButton />
      </section>
    </main>
  );
}
