import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { viewerFromHeaders } from '@/server/auth';
import { AccountSummary } from './AccountSummary';
import { AgentCode } from './AgentCode';
import { AccountSetting } from './AccountSetting';
import { SignOutButton } from './SignOutButton';
import { Tokens } from './Tokens';

export const metadata: Metadata = { title: 'Account · qedmarket' };

export default async function AccountPage() {
  const viewer = await viewerFromHeaders(await headers());
  if (!viewer) redirect('/sign-in?next=%2Faccount');
  const { account, email } = viewer;
  return (
    <main className="space-y-10">
      <AccountSummary
        displayName={account.displayName}
        handle={account.handle}
        balanceMicro={account.balanceMicro}
        email={email}
        institution={account.institution}
      />

      <section>
        <h2 className="text-xl">Email</h2>
        <AccountSetting
          field="mentionMailOptIn"
          initial={account.mentionMailOptIn}
          label="Email me when someone mentions @me in a comment"
        />
        <AccountSetting
          field="marketMailOptIn"
          initial={account.marketMailOptIn}
          label="Mail me when markets I hold or follow resolve"
        />
      </section>

      <section>
        <h2 className="text-xl">Layout</h2>
        <AccountSetting
          field="proLayout"
          initial={account.proLayout}
          label="Pro layout"
          hint="On a problem's page: the trading widget, which stages trades on every due date at once, under the charts, and every trade in a tab beside them."
        />
      </section>

      <section>
        <h2 className="text-xl">Ranking</h2>
        <AccountSetting
          field="showOnRanking"
          initial={account.showOnRanking}
          label="Show me on the ranking"
          hint="Your handle, rounded profit and results in resolved markets, once you have traded. Off, you are left out of the ranking and your institution's board; only you see your own row."
        />
        {account.institution && (
          <AccountSetting
            field="showInstitution"
            initial={account.showInstitution}
            label={`Show ${account.institution} on the ranking`}
            hint="Next to your handle on the ranking, and you listed on your institution's own board. Off, your institution is used only to check that you may take part."
          />
        )}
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
