'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { SignInLink } from '@/components/SignInLink';
import { Button, Field, Fine, Input } from '@/components/ui';
import { track } from '@/lib/track';
import { MAX_EXPORT_BYTES } from '@/lib/exports';
import { Sha256 } from '@/lib/sha256';
import { submissionPath } from '@/lib/paths';
import { paramsFromInputs, SUBMIT_MESSAGES, type FieldInput } from '@/lib/submissions';
import type { SubmissionMethodView } from '@/lib/contract';
import { VerifierInput } from '@/components/VerifierInput';

/**
 * An export its submitter built on their own machine, instead of a repository (issue #33): the file is
 * hashed here, uploaded straight to the store on a URL tied to that hash, then submitted to the selected method.
 */
export function ExportForm({
  marketId,
  methodId,
  method,
  signedOut,
  busy,
  onBusy,
  onNote,
}: {
  marketId: string | null;
  methodId: string;
  method: SubmissionMethodView;
  signedOut: boolean;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onNote: (n: Note | null) => void;
}) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [source, setSource] = useState('');
  const [inputs, setInputs] = useState<Record<string, FieldInput>>({});
  const [progress, setProgress] = useState<number | null>(null);
  const disabled = !marketId || busy;
  const hints = method.presentation.upload;
  const accept = [...(hints?.extensions ?? []), ...(hints?.mediaTypes ?? [])].join(',') || undefined;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!marketId || !file || signedOut) return;
    if (file.size > MAX_EXPORT_BYTES) {
      onNote({ ok: false, text: `The file is larger than ${MAX_EXPORT_BYTES.toLocaleString('en')} bytes.` });
      return;
    }
    const link = source.trim();
    if (link && !/^https:\/\/\S+$/.test(link)) {
      onNote({ ok: false, text: 'The source link must start with https://.' });
      return;
    }
    const built = paramsFromInputs(method.fields, inputs);
    if ('problem' in built) {
      onNote({ ok: false, text: built.problem });
      return;
    }
    const { params } = built;
    onBusy(true);
    try {
      onNote({ ok: true, text: 'Hashing the file…' });
      let sha256: string;
      try {
        sha256 = await hash(file, (p) => onNote({ ok: true, text: `Hashing the file… ${Math.floor(p * 100)}%` }));
      } catch {
        onNote({ ok: false, text: 'The file could not be read. Pick it again, or upload it with the API.' });
        return;
      }
      const asked = await post('/api/v1/exports', { sha256, bytes: file.size, marketId, method: methodId, params });
      if (!asked.ok) return refuse(asked);
      onNote({ ok: true, text: 'Uploading…' });
      const sent = await put(asked.body.upload, file, setProgress);
      setProgress(null);
      if (!sent) {
        onNote({ ok: false, text: 'The upload failed. Check your connection and try again.' });
        return;
      }
      const locator = { export: { sha256 }, params, ...(link ? { source: link } : {}) };
      const res = await post(`/api/v1/markets/${marketId}/submissions`, { method: methodId, locator });
      if (!res.ok) return refuse(res);
      track('proof_submitted', { on: res.status === 200, kind: 'export' });
      router.push(`${submissionPath(res.body.id)}${res.status === 200 ? '?again=1' : ''}`);
    } catch {
      onNote({ ok: false, text: 'The request failed. Check your connection and try again.' });
    } finally {
      onBusy(false);
    }
  }

  function refuse(res: Answer) {
    const code: string | undefined = res.body?.error?.code ?? (res.status === 401 ? 'unauthorized' : undefined);
    track('proof_refused', { reason: code ?? String(res.status), kind: 'export' });
    onNote({ ok: false, text: (code && SUBMIT_MESSAGES[code]) || res.body?.error?.message || 'Something went wrong.' });
    if (res.status === 401) router.refresh();
  }

  return (
    <form onSubmit={submit} aria-label="Submit a proof file" className="font-sans text-sm">
      <Field label="Proof file">
        <input
          type="file"
          name="export"
          accept={accept}
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          disabled={disabled}
          required
          className="block w-full text-[13px]"
        />
      </Field>
      <Field label="Source (optional, shown as unverified)">
        <Input
          name="source"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          placeholder="https://github.com/you/proof"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
        />
      </Field>
      {Object.entries(method.fields).map(([name, field]) => (
        <VerifierInput
          key={name}
          field={field}
          value={inputs[name]}
          onChange={(value) => setInputs((previous) => ({ ...previous, [name]: value }))}
          disabled={disabled}
        />
      ))}
      {signedOut ? (
        // Nothing to keep through sign-in: a browser can't hand a file back.
        <Button asChild className="mt-4">
          <SignInLink>Sign in to submit</SignInLink>
        </Button>
      ) : (
        <Button type="submit" disabled={disabled || !file} className="mt-4">
          {busy
            ? progress === null
              ? 'Submitting…'
              : `Uploading ${Math.floor(progress * 100)}%`
            : 'Upload and submit'}
        </Button>
      )}
      <Fine>At most {(MAX_EXPORT_BYTES / 1e9).toLocaleString('en')} GB. The upload is kept for a few days.</Fine>
    </form>
  );
}

export interface Note {
  ok: boolean;
  text: string;
}

interface Answer {
  ok: boolean;
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

async function post(url: string, body: unknown): Promise<Answer> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) };
}

/** The file's sha256, in hex, read a few megabytes at a time: a gigabyte at once can be more than a tab may hold. */
async function hash(file: File, onProgress: (p: number) => void): Promise<string> {
  const hasher = new Sha256();
  const CHUNK = 8 << 20;
  for (let at = 0; at < file.size; at += CHUNK) {
    hasher.update(new Uint8Array(await file.slice(at, at + CHUNK).arrayBuffer()));
    onProgress(Math.min(1, (at + CHUNK) / file.size));
  }
  return hasher.hex();
}

/** One PUT straight to the store, with the signed headers as they are. XHR, for its progress. */
function put(
  upload: { url: string; method: 'PUT'; headers: Record<string, string> },
  file: File,
  onProgress: (p: number) => void,
): Promise<boolean> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open(upload.method, upload.url);
    for (const [name, value] of Object.entries(upload.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300);
    xhr.onerror = () => resolve(false);
    xhr.send(file);
  });
}
