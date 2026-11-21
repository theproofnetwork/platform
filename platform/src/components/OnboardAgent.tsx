'use client';

import { useState } from 'react';
import { agentPrompt } from '@/lib/agent-prompt';
import { Button, CopyField, Fine, Note, type ButtonProps } from './ui';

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

/**
 * Ported from acceptodds: copies `lib/agent-prompt.ts`'s prompt for the
 * viewer's AI agent. Signed in, the prompt carries a one-time code
 * (`POST /api/v1/me/agent-code`, a new one each press), so the agent signs in
 * without a mail; signed out, the agent has a code mailed to the person.
 * Where there is no clipboard, the prompt is shown to copy by hand.
 */
export function OnboardAgent({
  signedIn,
  label = 'Copy the prompt',
  copiedLabel = 'Prompt copied',
  ...button
}: { signedIn: boolean; label?: string; copiedLabel?: string } & Omit<ButtonProps, 'onClick' | 'children'>) {
  const [state, setState] = useState<'idle' | 'busy' | 'copied' | 'shown' | 'failed'>('idle');
  const [prompt, setPrompt] = useState('');

  async function build(): Promise<string> {
    let signIn: { email: string; code: string } | undefined;
    if (signedIn) {
      const res = await fetch('/api/v1/me/agent-code', { method: 'POST' });
      if (!res.ok) throw new Error('agent-code');
      const { email, code } = (await res.json()) as { email: string; code: string };
      signIn = { email, code };
    }
    const text = agentPrompt(window.location.origin, signIn);
    setPrompt(text);
    return text;
  }

  async function press() {
    setState('busy');
    const pending = build();
    // Not awaited first: the copy has to start inside the click.
    const copied = await copyWhenReady(pending);
    try {
      await pending;
    } catch {
      setState('failed');
      return;
    }
    setState(copied ? 'copied' : 'shown');
  }

  return (
    <div>
      <Button type="button" {...button} disabled={state === 'busy'} onClick={() => void press()}>
        {state === 'copied' ? copiedLabel : label}
      </Button>
      {state === 'copied' && <Fine as="div">Paste it into your AI agent.</Fine>}
      {state === 'shown' && (
        <div className="mt-2 text-left">
          <Fine as="div" className="mb-1">
            Copy this into your AI agent:
          </Fine>
          <CopyField value={prompt} wrap className="max-h-48 overflow-y-auto" />
        </div>
      )}
      {state === 'failed' && <Note ok={false}>Could not make the prompt. Try again in a moment.</Note>}
    </div>
  );
}
