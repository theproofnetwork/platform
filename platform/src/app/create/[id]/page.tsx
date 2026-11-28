import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import type { PendingMarketJson } from '@/lib/create-market';
import { UUID } from '@/lib/paths';
import { toWire } from '@/server/api/http';
import { viewerFromHeaders } from '@/server/auth';
import { findPendingMarket, presentPendingMarket } from '@/server/pending-markets';
import { PendingLive } from './PendingLive';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Pending market · qedmarket', robots: { index: false } };

type Props = { params: Promise<{ id: string }> };

/**
 * A market asked for while the verifier checks its statement (issue #72): how
 * far it is, polled from `GET /pending-markets/{id}`, and for its creator a
 * way to cancel it. Public, like the market it becomes.
 */
export default async function PendingMarketPage({ params }: Props) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const row = await findPendingMarket(id);
  if (!row) notFound();
  const viewer = await viewerFromHeaders(await headers());
  const pending = toWire(await presentPendingMarket(row)) as PendingMarketJson;
  return (
    <main>
      <PendingLive initial={pending} mine={viewer?.account.id === row.createdBy} />
    </main>
  );
}
