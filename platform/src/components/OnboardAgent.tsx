'use client';

import { useEffect, useRef, useState } from 'react';
import { agentPrompt } from '@/lib/agent-prompt';
import { AgentPromptField } from './AgentPromptField';
import { Note } from './ui';

/** The prompt; signed in, with a new one-time code. */
async function buildPrompt(signedIn: boolean): Promise<string> {
  let code: string | undefined;
  if (signedIn) {
    const res = await fetch('/api/v1/me/agent-code', { method: 'POST' });
    if (!res.ok) throw new Error('agent-code');
    ({ code } = (await res.json()) as { code: string });
  }
  return agentPrompt(window.location.origin, code);
}

/** The prompt being made, and whether it was copied, from a click that copies it at once. */
export type PreparedPrompt = { prompt: Promise<string>; copied: Promise<boolean> };

/**
 * Makes the prompt and copies it, in the click itself (#78: "Onboard your agent" copies as it opens the box). The
 * clipboard gets the text still to come, which Safari accepts only within the click; where `ClipboardItem` can't
 * take it, the text is written once it is there, which Chrome and Firefox still allow so soon after a click.
 */
export function prepareAgentPrompt(signedIn: boolean): PreparedPrompt {
  const prompt = buildPrompt(signedIn);
  const writeText = () => prompt.then((text) => navigator.clipboard.writeText(text));
  let write: Promise<void>;
  try {
    write =
      typeof ClipboardItem === 'undefined'
        ? writeText()
        : navigator.clipboard
            .write([
              new ClipboardItem({ 'text/plain': prompt.then((text) => new Blob([text], { type: 'text/plain' })) }),
            ])
            .catch(writeText);
  } catch {
    write = writeText();
  }
  return {
    prompt,
    copied: write.then(
      () => true,
      () => false,
    ),
  };
}

/**
 * Shows `lib/agent-prompt.ts`'s short prompt for the viewer's AI agent in an
 * `AgentPromptField` with its big "Copy the prompt" button. Signed in, the
 * prompt carries a one-time code (`POST /api/v1/me/agent-code`), made once
 * when this appears, so the agent signs in without a mail; signed out, the
 * agent signs in through the person's browser or a mailed code. The button waits for the prompt, so
 * the copy itself never waits (Safari refuses a write after an `await`). With `prepared`, the prompt a click
 * already made and copied ({@link prepareAgentPrompt}) is shown instead of a new one, marked as copied.
 */
export function OnboardAgent({
  signedIn,
  source,
  onCopied,
  prepared,
  className,
}: {
  signedIn: boolean;
  prepared?: PreparedPrompt;
  /** `[onboard your agent]` straight to the prompt ('agent_link'), or the end of the tour ('tour'). */
  source: 'tour' | 'agent_link';
  onCopied?: () => void;
  className?: string;
}) {
  const [prompt, setPrompt] = useState('');
  const [failed, setFailed] = useState(false);
  // The prompt, once: a ref survives React's dev double mount, which would otherwise mint two codes.
  const pending = useRef<Promise<string> | null>(null);

  useEffect(() => {
    if (pending.current) return;
    pending.current = prepared?.prompt ?? buildPrompt(signedIn);
    pending.current.then(setPrompt, () => setFailed(true));
  }, [signedIn, prepared]);

  if (failed) return <Note ok={false}>Could not make the prompt. Try again in a moment.</Note>;
  return (
    <AgentPromptField
      prompt={prompt}
      big
      source={source}
      onCopied={onCopied}
      copied={prepared?.copied}
      className={className}
    />
  );
}
