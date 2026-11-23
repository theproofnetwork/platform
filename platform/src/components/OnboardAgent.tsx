'use client';

import { useEffect, useRef, useState } from 'react';
import { agentPrompt } from '@/lib/agent-prompt';
import { AgentPromptField } from './AgentPromptField';
import { Note } from './ui';

/** The prompt; signed in, with a new one-time code. */
async function buildPrompt(signedIn: boolean): Promise<string> {
  let signIn: { email: string; code: string } | undefined;
  if (signedIn) {
    const res = await fetch('/api/v1/me/agent-code', { method: 'POST' });
    if (!res.ok) throw new Error('agent-code');
    const { email, code } = (await res.json()) as { email: string; code: string };
    signIn = { email, code };
  }
  return agentPrompt(window.location.origin, signIn);
}

/**
 * Shows `lib/agent-prompt.ts`'s short prompt for the viewer's AI agent in an
 * `AgentPromptField` with its big "Copy the prompt" button. Signed in, the
 * prompt carries a one-time code (`POST /api/v1/me/agent-code`), made once
 * when this appears, so the agent signs in without a mail; signed out, the
 * agent has a code mailed to the person. The button waits for the prompt, so
 * the copy itself never waits (Safari refuses a write after an `await`).
 */
export function OnboardAgent({ signedIn, className }: { signedIn: boolean; className?: string }) {
  const [prompt, setPrompt] = useState('');
  const [failed, setFailed] = useState(false);
  // The prompt, once: a ref survives React's dev double mount, which would otherwise mint two codes.
  const pending = useRef<Promise<string> | null>(null);

  useEffect(() => {
    if (pending.current) return;
    pending.current = buildPrompt(signedIn);
    pending.current.then(setPrompt, () => setFailed(true));
  }, [signedIn]);

  if (failed) return <Note ok={false}>Could not make the prompt. Try again in a moment.</Note>;
  return <AgentPromptField prompt={prompt} big className={className} />;
}
