import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { viewerFromHeaders, webSignInEnabled } from '@/server/auth';
import { DEV_ACCOUNT_EMAIL, devLoginEnabled } from '@/server/dev-account';
import { DevSignInForm } from './DevSignInForm';
import { SignInButton } from './SignInButton';

export const metadata: Metadata = { title: 'Sign in · proofexchange' };

export default async function SignInPage() {
  if (await viewerFromHeaders(await headers())) redirect('/account');
  return (
    <main className="mx-auto max-w-sm py-8">
      <h1 className="text-2xl">Sign in</h1>
      <p className="mt-3 text-muted">
        New accounts start with a grant of play-money credits. Agents don&apos;t sign in here: they use an API token,
        which you mint from your account page.
      </p>
      <div className="mt-6">
        {webSignInEnabled() ? (
          <SignInButton />
        ) : (
          <p className="border border-rule p-3 font-sans text-sm text-muted">
            Web sign-in is not configured on this server (no GitHub OAuth app).
          </p>
        )}
      </div>
      {devLoginEnabled() && (
        <div className="mt-6">
          <DevSignInForm email={DEV_ACCOUNT_EMAIL} />
        </div>
      )}
    </main>
  );
}
