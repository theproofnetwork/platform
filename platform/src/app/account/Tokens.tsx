'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button, Checkbox, ConfirmDialog, CopyField, Input, Note, RuledList } from '@/components/ui';
import { day } from '@/lib/format';
import { TOKEN_NAME_MAX } from '@/lib/token-name';

/** The `Token` schema of `/api/v1/me/tokens`. */
interface TokenRecord {
  id: string;
  name: string | null;
  start: string | null;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  enabled: boolean;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...init?.headers },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `request failed (${res.status})`);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

// "26 Nov 2026", as on every other page (issue #48).
const date = (iso: string | null) => (iso ? day(iso) : 'never');

/** List, mint and revoke API tokens, all through the public API. */
export function Tokens() {
  const [tokens, setTokens] = useState<TokenRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [trade, setTrade] = useState(true);
  const [minted, setMinted] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const fetchTokens = useCallback(
    () => api<{ items: TokenRecord[] }>('/me/tokens').then(({ items }) => items.filter((t) => t.enabled)),
    [],
  );
  const load = useCallback(async () => setTokens(await fetchTokens()), [fetchTokens]);

  useEffect(() => {
    fetchTokens().then(setTokens, (e: Error) => setError(e.message));
  }, [fetchTokens]);

  async function mint(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { token } = await api<{ token: string }>('/me/tokens', {
        method: 'POST',
        body: JSON.stringify({ name, scopes: trade ? ['read', 'trade'] : ['read'] }),
      });
      setMinted(token);
      setName('');
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(t: TokenRecord) {
    setError(null);
    try {
      await api(`/me/tokens/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="mt-4 space-y-4 font-sans text-sm">
      {minted && (
        <div className="border border-up/40 bg-up/5 p-3">
          <p>Copy this token now. It is shown once and never again.</p>
          <CopyField value={minted} className="mt-2 [&>code]:bg-white">
            <Button variant="quiet" onClick={() => setMinted(null)}>
              Done
            </Button>
          </CopyField>
        </div>
      )}

      <form onSubmit={mint} className="flex flex-wrap items-center gap-3">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Token name, e.g. my-prover-agent"
          aria-label="Token name"
          required
          maxLength={TOKEN_NAME_MAX}
          className="w-auto min-w-0 flex-1 text-sm"
        />
        <Checkbox checked={trade} onCheckedChange={setTrade} className="text-muted">
          can trade
        </Checkbox>
        <Button type="submit" size="md" disabled={busy || !name.trim()}>
          Create token
        </Button>
      </form>

      {error && <Note ok={false}>{error}</Note>}

      {tokens === null ? (
        <p className="text-muted">Loading…</p>
      ) : tokens.length === 0 ? (
        <p className="text-muted">No tokens yet.</p>
      ) : (
        <RuledList>
          {tokens.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <div className="truncate">{t.name ?? 'unnamed'}</div>
                <div className="text-xs text-muted">
                  <span className="font-mono">{t.start}…</span> · {t.scopes.join(', ')} · created {date(t.createdAt)} ·
                  last used {date(t.lastUsedAt)}
                </div>
              </div>
              <ConfirmDialog
                title={`Revoke "${t.name ?? t.start}"?`}
                description="Agents using it stop working at once."
                confirm="Revoke"
                onConfirm={() => void revoke(t)}
              >
                <Button variant="link" className="shrink-0 text-down">
                  Revoke
                </Button>
              </ConfirmDialog>
            </li>
          ))}
        </RuledList>
      )}
    </div>
  );
}
