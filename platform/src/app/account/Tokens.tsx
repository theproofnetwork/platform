'use client';

import { useCallback, useEffect, useState } from 'react';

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

const date = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : 'never');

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
    if (!confirm(`Revoke "${t.name ?? t.start}"? Agents using it stop working at once.`)) return;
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
          <div className="mt-2 flex items-center gap-2">
            <code className="flex-1 overflow-x-auto bg-white px-2 py-1 font-mono text-xs">{minted}</code>
            <button
              type="button"
              className="border border-rule px-2 py-1 hover:border-ink"
              onClick={() => void navigator.clipboard.writeText(minted)}
            >
              Copy
            </button>
            <button type="button" className="text-muted hover:text-ink" onClick={() => setMinted(null)}>
              Done
            </button>
          </div>
        </div>
      )}

      <form onSubmit={mint} className="flex flex-wrap items-center gap-3">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Token name, e.g. my-prover-agent"
          required
          maxLength={100}
          className="min-w-0 flex-1 border border-rule bg-white px-2 py-1.5 focus:border-ink focus:outline-none"
        />
        <label className="flex items-center gap-1.5 text-muted">
          <input type="checkbox" checked={trade} onChange={(e) => setTrade(e.target.checked)} />
          can trade
        </label>
        <button
          type="submit"
          disabled={busy || !name.trim()}
          className="border border-ink bg-ink px-3 py-1.5 text-bg hover:opacity-90 disabled:opacity-50"
        >
          Create token
        </button>
      </form>

      {error && <p className="text-down">{error}</p>}

      {tokens === null ? (
        <p className="text-muted">Loading…</p>
      ) : tokens.length === 0 ? (
        <p className="text-muted">No tokens yet.</p>
      ) : (
        <ul className="divide-y divide-rule border-y border-rule">
          {tokens.map((t) => (
            <li key={t.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <div className="truncate">{t.name ?? 'unnamed'}</div>
                <div className="text-xs text-muted">
                  <span className="font-mono">{t.start}…</span> · {t.scopes.join(', ')} · created {date(t.createdAt)} ·
                  last used {date(t.lastUsedAt)}
                </div>
              </div>
              <button type="button" onClick={() => void revoke(t)} className="shrink-0 text-down hover:underline">
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
