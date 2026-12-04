'use client';

import { useState } from 'react';
import { Button, Field, Input, Note } from '@/components/ui';
import { isBlankLink, LINK_KINDS, LINK_SITES, parseProfileLink, type LinkKind } from '@/lib/profile-links';

type Values = Record<LinkKind, string>;
type Problems = Partial<Record<LinkKind, string>>;

/** What the form shows of the links the account has: one text per site, empty for none. */
export function linkValues(links: { kind: LinkKind; value: string }[]): Values {
  const values = Object.fromEntries(LINK_KINDS.map((k) => [k, ''])) as Values;
  for (const l of links) values[l.kind] = l.value;
  return values;
}

/**
 * The fields for the links on the person's profile (#371): GitHub, ORCID, X, Bluesky, Mastodon, LinkedIn and a
 * website. Each takes a handle or an id, and the link is built from it, so it always goes to that site. They are
 * public and not verified, which the form says. Checked here with the function the server checks with
 * (`lib/profile-links.ts`), and saved through `PATCH /api/v1/me`: only the fields that changed are sent, and an
 * emptied field removes its link.
 */
export function ProfileLinksForm({ initial }: { initial: { kind: LinkKind; value: string }[] }) {
  const [saved, setSaved] = useState<Values>(() => linkValues(initial));
  const [values, setValues] = useState<Values>(saved);
  const [problems, setProblems] = useState<Problems>({});
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const changed = LINK_KINDS.filter((k) => values[k].trim() !== saved[k]);

  function check(kind: LinkKind, text: string): string | undefined {
    if (isBlankLink(text)) return undefined;
    const parsed = parseProfileLink(kind, text);
    return parsed.ok ? undefined : parsed.problem;
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setNote(null);
    const found: Problems = {};
    for (const k of changed) {
      const problem = check(k, values[k]);
      if (problem) found[k] = problem;
    }
    setProblems(found);
    if (Object.keys(found).length > 0) return;
    if (changed.length === 0) {
      setNote({ ok: true, text: 'Nothing to save.' });
      return;
    }
    setBusy(true);
    try {
      const links = Object.fromEntries(changed.map((k) => [k, isBlankLink(values[k]) ? null : values[k].trim()]));
      const res = await fetch('/api/v1/me', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ links }),
      });
      if (!res.ok) {
        setNote({ ok: false, text: 'Could not save. Check the fields and try again.' });
        return;
      }
      // What the server stored: the same links, written the way it keeps them (lower-case servers, no @).
      const next = linkValues(((await res.json()) as { links: { kind: LinkKind; value: string }[] }).links);
      setSaved(next);
      setValues(next);
      setNote({ ok: true, text: 'Saved.' });
    } catch {
      setNote({ ok: false, text: 'Could not save. Check your connection and try again.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void save(e)} noValidate className="mt-3 max-w-md font-sans text-sm">
      <p className="text-[13px] text-muted">
        These links are public: they show on your profile for everyone, marked as not verified, because qedmarket does
        not check that they are yours. Leave a field empty for no link.
      </p>
      {LINK_KINDS.map((kind) => {
        const site = LINK_SITES[kind];
        const problem = problems[kind];
        return (
          <div key={kind}>
            <Field label={site.label}>
              <Input
                name={kind}
                value={values[kind]}
                maxLength={site.maxLength + 1}
                placeholder={site.placeholder}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                inputMode={kind === 'website' ? 'url' : 'text'}
                aria-invalid={problem ? true : undefined}
                disabled={busy}
                className="mt-1"
                onChange={(e) => {
                  setValues({ ...values, [kind]: e.target.value });
                  setNote(null);
                  if (problem) setProblems({ ...problems, [kind]: check(kind, e.target.value) });
                }}
              />
              <span className="mt-0.5 block text-xs text-faint">{site.hint}</span>
            </Field>
            {problem && <Note ok={false}>{problem}</Note>}
          </div>
        );
      })}
      <Button type="submit" size="md" disabled={busy} className="mt-4">
        Save links
      </Button>
      {note && <Note ok={note.ok}>{note.text}</Note>}
    </form>
  );
}
