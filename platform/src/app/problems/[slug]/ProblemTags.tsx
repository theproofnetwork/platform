'use client';

import { useState } from 'react';
import { TagLink } from '@/components/TagLink';
import { Button, Input, Note, ScrollArea } from '@/components/ui';
import { MAX_TAGS, normalizeTags } from '@/lib/tags';

/**
 * A problem's tags, each linking to the problems with it; for its creator or
 * an admin, an editor: one comma-separated field, saved through the public
 * API (`PUT /api/v1/problems/{id}/tags`).
 */
export function ProblemTags({
  problemId,
  tags,
  canEdit,
  onSaved,
}: {
  problemId: string;
  tags: string[];
  canEdit: boolean;
  onSaved: (tags: string[]) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (tags.length === 0 && !canEdit) return null;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const parts = draft
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t !== '');
    const checked = normalizeTags(parts);
    if ('error' in checked) {
      setError(checked.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/problems/${problemId}/tags`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tags: checked.tags }),
      });
      const body = (await res.json().catch(() => null)) as { tags?: string[]; error?: { message?: string } } | null;
      if (!res.ok || !body?.tags) {
        setError(body?.error?.message ?? `saving failed (${res.status})`);
        return;
      }
      onSaved(body.tags);
      setEditing(false);
    } finally {
      setBusy(false);
    }
  }

  if (editing) {
    return (
      <form onSubmit={save} className="mt-3 max-w-[480px] font-sans text-[13px]">
        <div className="flex gap-2">
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-label="Tags, separated by commas"
            placeholder="millennium problem, number theory"
            autoFocus
            maxLength={MAX_TAGS * 50}
          />
          <Button type="submit" variant="secondary" size="md" disabled={busy}>
            Save
          </Button>
          <Button type="button" variant="ghost" size="md" onClick={() => setEditing(false)} disabled={busy}>
            Cancel
          </Button>
        </div>
        <p className="mt-1 text-xs text-muted">Separated by commas; at most {MAX_TAGS}.</p>
        {error && <Note ok={false}>{error}</Note>}
      </form>
    );
  }

  return (
    <ScrollArea bare className="mt-3" scrollClassName="flex items-baseline gap-1.5 font-sans text-xs whitespace-nowrap">
      {tags.map((t) => (
        <TagLink key={t} tag={t} />
      ))}
      {canEdit && (
        <Button
          type="button"
          variant="link"
          className="ml-1 text-xs"
          onClick={() => {
            setDraft(tags.join(', '));
            setError(null);
            setEditing(true);
          }}
        >
          {tags.length === 0 ? 'add tags' : 'edit tags'}
        </Button>
      )}
    </ScrollArea>
  );
}
