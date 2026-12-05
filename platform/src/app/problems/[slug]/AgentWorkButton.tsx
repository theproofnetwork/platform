'use client';

import { Bot } from 'lucide-react';
import { OnboardAgent } from '@/components/OnboardAgent';
import { Button, Dialog, DialogContent, DialogTitle, DialogTrigger, Tip } from '@/components/ui';
import { AGENT_GUIDE_PATH, agentProblemTask } from '@/lib/agent-prompt';

const label = 'Let your agent work on it';

/**
 * "Let your agent work on it" (#367), next to Share and Follow on a problem's page: a dialog with a prompt to paste
 * into the person's AI agent, which signs in (as them, with a one-time code when they are signed in) and then works on
 * this problem. It is the account page's and the tour's onboarding, put where people look at a problem. With no
 * market open, the prompt asks the agent to read instead of to submit.
 */
export function AgentWorkButton({ number, open, signedIn }: { number: number; open: boolean; signedIn: boolean }) {
  return (
    <Dialog>
      <Tip content={label}>
        <DialogTrigger asChild>
          <Button aria-label={label} variant="subtle" size="sm" className="inline-flex items-center px-2.5">
            <Bot aria-hidden="true" strokeWidth={1.75} className="size-4" />
          </Button>
        </DialogTrigger>
      </Tip>
      <DialogContent>
        <DialogTitle className="mb-1 font-serif text-lg font-normal">{label}</DialogTitle>
        {/* Mounted only while the dialog is open: the code for a signed-in person is made then, not on every page view. */}
        <AgentWork number={number} open={open} signedIn={signedIn} />
      </DialogContent>
    </Dialog>
  );
}

/** The dialog's body: the prompt, made in the browser (it holds the site's own address), and what the agent will be. */
function AgentWork({ number, open, signedIn }: { number: number; open: boolean; signedIn: boolean }) {
  return (
    <>
      <p className="mb-4 font-sans text-sm text-muted">
        {open
          ? 'Paste this into your AI agent. It signs in as you, reads the problem, and looks for a proof.'
          : 'Paste this into your AI agent. It signs in as you and reads the problem. Nothing on it is open for proofs.'}
      </p>
      <OnboardAgent
        signedIn={signedIn}
        source="problem"
        task={agentProblemTask(window.location.origin, number, open)}
        className="mt-0"
      />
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
    </>
  );
}
