'use client';

import { useEffect, useRef, useState } from 'react';
import { agentPrompt } from '@/lib/agent-prompt';
import { Button, CodeBlock, Fine, Note, type ButtonProps } from './ui';

/**
 * Puts `text` on the clipboard once `pending` resolves. Safari drops the
 * click's permission to write across an `await`, so the write starts in the
 * click itself and is handed the text as a promise; elsewhere, written after.
 */
async function copyWhenReady(pending: Promise<string>): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const blob = pending.then((text) => new Blob([text], { type: 'text/plain' }));
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
      return true;
    }
  } catch {
    // Fall through: some browsers refuse a promised item.
  }
  try {
    await navigator.clipboard.writeText(await pending);
    return true;
  } catch {
    return false;
  }
}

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
 * Ported from acceptodds: shows `lib/agent-prompt.ts`'s short prompt for the
 * viewer's AI agent, with a button that copies it. The text is there to select
 * and copy by hand too, where the clipboard fails. Signed in, the prompt
 * carries a one-time code (`POST /api/v1/me/agent-code`), made once when this
 * appears, so the agent signs in without a mail; signed out, the agent has a
 * code mailed to the person.
 */
export function OnboardAgent({
  signedIn,
  label = 'Copy the prompt',
  copiedLabel = 'Prompt copied',
  ...button
}: { signedIn: boolean; label?: string; copiedLabel?: string } & Omit<ButtonProps, 'onClick' | 'children'>) {
  const [state, setState] = useState<'idle' | 'copied' | 'refused' | 'failed'>('idle');
  const [prompt, setPrompt] = useState('');
  // The prompt, once: a ref survives React's dev double mount, which would otherwise mint two codes.
  const pending = useRef<Promise<string> | null>(null);

  useEffect(() => {
    if (pending.current) return;
    pending.current = buildPrompt(signedIn);
    pending.current.then(setPrompt, () => setState('failed'));
  }, [signedIn]);

  async function press() {
    if (!pending.current) return;
    setState((await copyWhenReady(pending.current)) ? 'copied' : 'refused');
  }

  if (state === 'failed') return <Note ok={false}>Could not make the prompt. Try again in a moment.</Note>;

  return (
    <div>
      <CodeBlock wrap selectAll className="mb-3 min-h-[4.5rem] py-1.5">
        {prompt || ' '}
      </CodeBlock>
      <Button type="button" {...button} disabled={!prompt} onClick={() => void press()}>
        {state === 'copied' ? copiedLabel : label}
      </Button>
      {/* Always mounted, so a screen reader announces what the copy did. */}
      <div role="status">
        {state === 'copied' && <Fine as="div">Paste it into your AI agent.</Fine>}
        {state === 'refused' && <Fine as="div">Could not copy it: select the text above and copy it yourself.</Fine>}
      </div>
    </div>
  );
}
