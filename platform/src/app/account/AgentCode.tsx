'use client';

import { useState } from 'react';
import { AgentPromptField } from '@/components/AgentPromptField';
import { Button, Note } from '@/components/ui';

/**
 * A code to give an AI agent (`POST /me/agent-code`): with the address, it
 * trades it for a token at `POST /agent/token`. No mail, and the agent never
 * sees a password or this session.
 */
export function AgentCode() {
  const [code, setCode] = useState<{ email: string; code: string; expiresAt: string } | null>(null);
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

  const prompt = code
    ? `Trade for me on proofexchange. Sign in by sending POST ${window.location.origin}/api/v1/agent/token ` +
      `with {"email": "${code.email}", "code": "${code.code}"}: the answer's token is your API key. ` +
      `The API is described at ${window.location.origin}/api/v1/openapi.json.`
    : '';

  return (
    <div className="mt-4 space-y-3 font-sans text-sm">
      <p className="text-muted">
        Get a one-time code for your AI agent: it trades the code for a token that can read and trade as you, named{' '}
        <span className="font-mono">ai-agent</span> in the list above. An agent can also ask for one itself, mailed to
        you, with <span className="font-mono">POST /api/v1/agent/code</span>.
      </p>
      {code ? (
        <div className="border border-rule bg-white p-3">
          <p>Give this to your agent. The code works once, until {new Date(code.expiresAt).toLocaleTimeString()}.</p>
          <AgentPromptField prompt={prompt} className="mt-2" />
        </div>
      ) : (
        <Button variant="outline" size="md" onClick={issue} disabled={busy}>
          {busy ? '…' : 'Get a code for my agent'}
        </Button>
      )}
      {error && <Note ok={false}>{error}</Note>}
    </div>
  );
}
