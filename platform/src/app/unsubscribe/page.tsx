import type { Metadata } from 'next';
import { UnsubscribeForm } from './UnsubscribeForm';

export const metadata: Metadata = { title: 'Unsubscribe · qedmarket', robots: { index: false } };
export const dynamic = 'force-dynamic';

/**
 * Where the unsubscribe link in a market mail lands (issue #94). Opening it
 * changes nothing, since mail scanners open links too; its one button posts
 * the token to `POST /api/v1/mail/unsubscribe`. No sign-in needed.
 */
export default async function UnsubscribePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { token } = await searchParams;
  return (
    <main className="mx-auto max-w-[420px] py-8">
      <h1 className="text-2xl">Unsubscribe</h1>
      <UnsubscribeForm token={typeof token === 'string' ? token : null} />
    </main>
  );
}
