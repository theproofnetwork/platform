import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { OnboardingCard } from '@/components/OnboardingCard';
import Link from 'next/link';
import { Button, Fine } from '@/components/ui';
import { authHref, VERIFY_EMAIL } from '@/lib/return-to';
import { agentLink, agentLinkPath, formatLinkId, sameNetwork } from '@/server/agent-links';
import { CLIENT_IP_HEADER } from '@/server/api/http';
import { viewerFromHeaders } from '@/server/auth';
import { Approve } from './Approve';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Connect your AI agent · proofexchange', robots: { index: false } };

/**
 * `/agent/connect/<id>`: where a person signs their AI agent in from their
 * browser (`server/agent-links.ts`). Signed out, it names the agent and
 * goes on to sign-in (which also signs up a new address) and back here; a new account names
 * itself first, so the person knows who the agent will act as. A browser on another network than the
 * agent's is warned, and approves only with the code the agent shows. Never
 * framed (`next.config.ts`).
 */
export default async function Connect({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const link = await agentLink(id);
  if (!link) {
    return (
      <OnboardingCard title="This link has ended" centered>
        <Fine>Ask your agent for a new one.</Fine>
      </OnboardingCard>
    );
  }
  const requestHeaders = await headers();
  const viewer = await viewerFromHeaders(requestHeaders);
  const here = agentLinkPath(link.id);
  if (!viewer) {
    // The sign-in page asks for an email first; its link also makes an account for a new address.
    return (
      <OnboardingCard title={link.agent ? <>Connect your agent: “{link.agent}”</> : 'Connect your agent'}>
        <Button asChild>
          <Link href={authHref('/sign-in', here)}>Continue</Link>
        </Button>
      </OnboardingCard>
    );
  }
  if (viewer.needsName) redirect(authHref(VERIFY_EMAIL, here));
  return (
    <Approve
      id={formatLinkId(link.id)}
      agent={link.agent}
      handle={viewer.account.handle}
      approved={link.approved}
      needsCode={!sameNetwork(link, requestHeaders.get(CLIENT_IP_HEADER))}
    />
  );
}
