import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { balance } from '@/lib/format';
import { viewerFromHeaders } from '@/server/auth';
import { AgentCode } from './AgentCode';
import { MailSetting } from './MailSetting';
import { SignOutButton } from './SignOutButton';
import { Tokens } from './Tokens';

export const metadata: Metadata = { title: 'Account · qedmarket' };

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
          <dd className="font-mono">{balance(account.balanceMicro)}</dd>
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
        <MailSetting
          field="mentionMailOptIn"
          initial={account.mentionMailOptIn}
          label="Email me when someone mentions @me in a comment"
        />
        <MailSetting
          field="marketMailOptIn"
          initial={account.marketMailOptIn}
          label="Mail me when markets I hold or follow resolve"
        />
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
