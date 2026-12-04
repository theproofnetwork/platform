'use client';

import { useEffect, useRef, useState } from 'react';
import { agentPrompt } from '@/lib/agent-prompt';
import { AgentPromptField } from './AgentPromptField';
import { Note } from './ui';

/** The prompt; signed in, with a new one-time code. `task` is what the agent does once signed in (#367). */
async function buildPrompt(signedIn: boolean, task?: string): Promise<string> {
  let code: string | undefined;
  if (signedIn) {
    const res = await fetch('/api/v1/me/agent-code', { method: 'POST' });
    if (!res.ok) throw new Error('agent-code');
    ({ code } = (await res.json()) as { code: string });
  }
  return agentPrompt(window.location.origin, code, task);
}

/**
 * The prompt being made, whether it was copied, and `cancel`, which stops a copy still waiting for the prompt: the
 * dialog closing calls it.
 */
export type PreparedPrompt = { prompt: Promise<string>; copied: Promise<boolean>; cancel: () => void };

/** How long the copy waits for the sign-in code before it gives up (#78's review). */
const COPY_WAIT_MS = 4000;

/**
 * Makes the prompt and copies it, in the click itself (#78: "Onboard your agent" copies as it opens the box). The
 * clipboard gets the text still to come, which Safari accepts only within the click; where `ClipboardItem` can't
 * take it, the text is written once it is there, which Chrome and Firefox still allow so soon after a click.
 *
 * The copy gives up after {@link COPY_WAIT_MS} or on `cancel`: a late write would replace whatever the person
 * copied since with a single-use sign-in code, to be pasted somewhere it doesn't belong (#78's review). The prompt
 * itself still comes, for the dialog to show.
 */
export function prepareAgentPrompt(signedIn: boolean, task?: string): PreparedPrompt {
  const prompt = buildPrompt(signedIn, task);
  let cancel = () => {};
  const stopped = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error('copy-timeout')), COPY_WAIT_MS);
    cancel = () => {
      clearTimeout(timer);
      reject(new Error('copy-cancelled'));
    };
    void prompt.finally(() => clearTimeout(timer)).catch(() => {});
  });
  // What the clipboard gets: the prompt, unless the copy stopped first.
  const text = Promise.race([prompt, stopped]);
  void text.catch(() => {});
  const writeText = () => text.then((t) => navigator.clipboard.writeText(t));
  let write: Promise<void>;
  try {
    write =
      typeof ClipboardItem === 'undefined'
        ? writeText()
        : navigator.clipboard
            .write([new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })])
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
    cancel,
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
  task,
  onCopied,
  prepared,
  className,
}: {
  signedIn: boolean;
  prepared?: PreparedPrompt;
  /** `[onboard your agent]` straight to the prompt ('agent_link'), the end of the tour ('tour'), or a problem's page ('problem'). */
  source: 'tour' | 'agent_link' | 'problem';
  /** What the agent is to do once it is signed in (`agentProblemTask`). */
  task?: string;
  onCopied?: () => void;
  className?: string;
}) {
  const [prompt, setPrompt] = useState('');
  const [failed, setFailed] = useState(false);
  // The prompt, once: a ref survives React's dev double mount, which would otherwise mint two codes.
  const pending = useRef<Promise<string> | null>(null);

  useEffect(() => {
    if (pending.current) return;
    pending.current = prepared?.prompt ?? buildPrompt(signedIn, task);
    pending.current.then(setPrompt, () => setFailed(true));
  }, [signedIn, prepared, task]);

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
