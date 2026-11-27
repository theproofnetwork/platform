'use client';

import { useState } from 'react';
import { AgentPromptField } from '@/components/AgentPromptField';
import { Button, Note } from '@/components/ui';
import { agentPrompt } from '@/lib/agent-prompt';

/**
 * A prompt with a one-time code for an AI agent (`POST /me/agent-code`): the
 * agent trades the code alone for a token at `POST /agent/token`. No mail,
 * and the agent never sees a password or this session.
 */
export function AgentCode() {
  const [code, setCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function issue() {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/v1/me/agent-code', { method: 'POST' }).catch(() => null);
    const body = await res?.json().catch(() => null);
    setBusy(false);
    if (!res?.ok) return setError(body?.error?.message ?? 'Could not make a code.');
    setCode(body);
  }

  return (
    <div className="mt-4 space-y-3 font-sans text-sm">
      <p className="text-muted">
        Get a prompt for your AI agent with a one-time code: it trades the code for a token that can read and trade as
        you, named after the agent (or <span className="font-mono">ai-agent</span>) in the list above. Without a code,
        an agent can also sign in by opening a page here in your browser for you to approve, or by having a code mailed
        to you.
      </p>
      {code ? (
        <div className="border border-rule bg-white p-3">
          <p>Paste this into your agent. The code works once, until {new Date(code.expiresAt).toLocaleTimeString()}.</p>
          <AgentPromptField prompt={agentPrompt(window.location.origin, code.code)} source="account" className="mt-2" />
        </div>
      ) : (
        <Button variant="outline" size="md" onClick={issue} disabled={busy}>
          {busy ? '…' : 'Get a prompt for my agent'}
        </Button>
      )}
      {error && <Note ok={false}>{error}</Note>}
    </div>
  );
}
