import type { Metadata } from 'next';
import { Suspense } from 'react';
import { BlockSkeleton, LinesSkeleton } from '@/components/Skeleton';
import { requireSessionCookie, signedInViewer } from '@/server/page-viewer';
import { AccountSummary } from './AccountSummary';
import { AgentCode } from './AgentCode';
import { AccountSetting } from './AccountSetting';
import { ChangeHandle } from './ChangeHandle';
import { DeleteAccount } from './DeleteAccount';
import { ProfileLinksSection } from './ProfileLinksSection';
import { SignOutButton } from './SignOutButton';
import { Tokens } from './Tokens';
import { deletionRefusedReason } from '@/server/deletion';
import { handleChangeState } from '@/server/handles';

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
        <h2 className="text-xl">Handle</h2>
        <Suspense fallback={<LinesSkeleton lines={2} className="mt-3 max-w-md" />}>
          <HandleSettings />
        </Suspense>
      </section>

      <section>
        <h2 className="text-xl">Email</h2>
        <Suspense fallback={<LinesSkeleton lines={2} className="mt-3 max-w-md" />}>
          <EmailSettings />
        </Suspense>
      </section>

      <section>
        <h2 className="text-xl">Layout</h2>
        <Suspense fallback={<LinesSkeleton lines={2} className="mt-3 max-w-md" />}>
          <LayoutSettings />
        </Suspense>
      </section>

      <Suspense fallback={null}>
        <RankingSettings />
      </Suspense>

      <section>
        <h2 className="text-xl">API tokens</h2>
        <Tokens />
      </section>

      <section>
        <h2 className="text-xl">Your AI agent</h2>
        <AgentCode />
      </section>

      <ProfileLinksSection />

      <section>
        <SignOutButton />
      </section>

      <section>
        <h2 className="text-xl">Delete your account</h2>
        <Suspense fallback={<LinesSkeleton lines={2} className="mt-3 max-w-md" />}>
          <DeleteSettings />
        </Suspense>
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
      institutionPublic={account.showInstitution}
    />
  );
}

async function HandleSettings() {
  const { account } = await signedInViewer(SIGN_IN);
  const change = await handleChangeState(account);
  return (
    <ChangeHandle
      handle={account.handle}
      allowed={change.allowed}
      availableAt={change.availableAt?.toISOString() ?? null}
      reason={change.reason}
    />
  );
}

async function DeleteSettings() {
  const { account } = await signedInViewer(SIGN_IN);
  return <DeleteAccount handle={account.handle} refused={deletionRefusedReason(account)} />;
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

/** Whether the ranking shows the account's institution (#370): on by default; none to choose without one. */
async function RankingSettings() {
  const { account } = await signedInViewer(SIGN_IN);
  if (!account.institution) return null;
  return (
    <section>
      <h2 className="text-xl">Ranking</h2>
      <AccountSetting
        field="showInstitution"
        initial={account.showInstitution}
        label={`Show ${account.institution} on the ranking`}
        hint="Next to your handle, and you on your institution's board. Off, the ranking shows your handle with the institution hidden; your numbers still count in your institution's totals."
      />
    </section>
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
