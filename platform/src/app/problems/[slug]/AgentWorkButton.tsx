'use client';

import { Bot } from 'lucide-react';
import { useState } from 'react';
import { OnboardAgent, prepareAgentPrompt, type PreparedPrompt } from '@/components/OnboardAgent';
import { Button, Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui';
import { AGENT_GUIDE_PATH, agentProblemTask } from '@/lib/agent-prompt';

/**
 * "Let your agent work on it" (#367), next to Share and Follow on a problem's page: a dialog with a prompt to paste
 * into the person's AI agent, which signs in (as them, with a one-time code when they are signed in) and then works on
 * this problem. It is the account page's and the tour's onboarding, put where people look at a problem. With no
 * market open, the prompt asks the agent to read instead of to submit.
 */
export function AgentWorkButton({ number, open, signedIn }: { number: number; open: boolean; signedIn: boolean }) {
  const [prepared, setPrepared] = useState<PreparedPrompt>();
  return (
    <Dialog
      onOpenChange={(visible) => {
        if (visible) {
          setPrepared(prepareAgentPrompt(signedIn, agentProblemTask(window.location.origin, number, open)));
        } else {
          prepared?.cancel();
          setPrepared(undefined);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="subtle" size="sm" className="inline-flex items-center gap-1.5 px-2.5">
          <Bot aria-hidden="true" strokeWidth={1.75} className="size-4" />
          Let your agent work on it
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle className="mb-1 font-serif text-lg font-normal">Let your agent work on it</DialogTitle>
        <p className="mb-4 font-sans text-sm text-muted">
          {open
            ? 'Paste this into your AI agent. It signs in as you, reads the problem, and looks for a proof.'
            : 'Paste this into your AI agent. It signs in as you and reads the problem. Nothing on it is open for proofs.'}
        </p>
        <OnboardAgent signedIn={signedIn} source="problem" prepared={prepared} className="mt-0" />
        <p className="mt-4 font-sans text-xs text-muted">
          {signedIn
            ? 'The code in it works once, for an hour. '
            : 'You are not signed in: the agent signs in or creates an account. '}
          The agent acts as you: what it trades and submits is shown as an agent&rsquo;s, counts for your account and in
          the ranking, and the terms of use apply to it.{' '}
          <a href={AGENT_GUIDE_PATH} className="underline hover:text-ink">
            What the agent is told
          </a>
        </p>
      </DialogContent>
    </Dialog>
  );
}
