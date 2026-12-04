import { Suspense } from 'react';
import { LinesSkeleton } from '@/components/Skeleton';
import { signedInViewer } from '@/server/page-viewer';
import { listProfileLinks } from '@/server/profile-links';
import { ProfileLinksForm } from './ProfileLinksForm';

/**
 * The account page's "Links" section (#371): its heading at once, the fields when the account's links are read, in
 * a boundary of their own like the page's other settings (#289). Self-contained, so the page adds one line.
 */
export function ProfileLinksSection() {
  return (
    <section>
      <h2 className="text-xl">Links</h2>
      <Suspense fallback={<LinesSkeleton lines={4} className="mt-3 max-w-md" />}>
        <Links />
      </Suspense>
    </section>
  );
}

async function Links() {
  const { account } = await signedInViewer('/sign-in?next=%2Faccount');
  const links = await listProfileLinks(account.id);
  return <ProfileLinksForm initial={links.map(({ kind, value }) => ({ kind, value }))} />;
}
