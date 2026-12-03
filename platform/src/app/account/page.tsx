import type { Metadata } from 'next';
import { Suspense } from 'react';
import { BlockSkeleton, LinesSkeleton } from '@/components/Skeleton';
import { requireSessionCookie, signedInViewer } from '@/server/page-viewer';
import { AccountSummary } from './AccountSummary';
import { AgentCode } from './AgentCode';
import { AccountSetting } from './AccountSetting';
import { SignOutButton } from './SignOutButton';
import { Tokens } from './Tokens';
import { getInstitutionMinAccounts } from '@/server/settings';
import { institutionIsPublic } from '@/server/views';

export const metadata: Metadata = { title: 'Account · qedmarket' };

const SIGN_IN = '/sign-in?next=%2Faccount';

/**
 * The account's settings. The headings, the tokens, the agent's code and signing out need no read and show at once
 * (#289); the account's name, balance and settings stream in when the session is read.
 */
export default async function AccountPage() {
  await requireSessionCookie(SIGN_IN);
  return (
    <main className="space-y-10">
      <Suspense fallback={<BlockSkeleton className="h-16 w-full max-w-xl" />}>
        <Summary />
      </Suspense>

      <section>
        <h2 className="text-xl">Email</h2>
        <Suspense fallback={<LinesSkeleton lines={2} className="mt-3 max-w-md" />}>
          <EmailSettings />
        </Suspense>
      </section>

      <Suspense fallback={<LinesSkeleton lines={2} className="mt-3 max-w-md" />}>
        <InstitutionSettings />
      </Suspense>

      <section>
        <h2 className="text-xl">Layout</h2>
        <Suspense fallback={<LinesSkeleton lines={2} className="mt-3 max-w-md" />}>
          <LayoutSettings />
        </Suspense>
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

async function Summary() {
  const { account, email } = await signedInViewer(SIGN_IN);
  return (
    <AccountSummary
      displayName={account.displayName}
      handle={account.handle}
      balanceMicro={account.balanceMicro}
      email={email}
      institution={account.institution}
      institutionHiddenReason={
        // The person's choice first, as on the ranking (#370).
        !account.showInstitution ? 'person' : (await institutionIsPublic(account.institution)) ? null : 'too_few'
      }
      institutionMinAccounts={await getInstitutionMinAccounts()}
    />
  );
}

/** The institution's switch (#370), only for an account that has one: an agent's has none. */
async function InstitutionSettings() {
  const { account } = await signedInViewer(SIGN_IN);
  if (!account.institution) return null;
  return (
    <section>
      <h2 className="text-xl">Institution</h2>
      <AccountSetting
        field="showInstitution"
        initial={account.showInstitution}
        label="Show my institution"
        hint="Beside your handle on the ranking, and listing you on your institution's board. Off, your numbers still count in your institution's totals, and in how many people it has."
      />
    </section>
  );
}

async function EmailSettings() {
  const { account } = await signedInViewer(SIGN_IN);
  return (
    <>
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
    </>
  );
}

async function LayoutSettings() {
  const { account } = await signedInViewer(SIGN_IN);
  return (
    <AccountSetting
      field="proLayout"
      initial={account.proLayout}
      label="Pro layout"
      hint="On a problem's page: the trading widget, which stages trades on every due date at once, under the charts, and every trade in a tab beside them."
    />
  );
}
