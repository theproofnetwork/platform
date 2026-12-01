'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { z } from 'zod';
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Note,
  SectionHeading,
  Table,
  TableBody,
  TableCaption,
  Td,
  Th,
} from '@/components/ui';
import { hasSubaddress, SUBADDRESS_REFUSED } from '@/lib/email-address';
import type * as A from '@/server/api/admin-schemas';

type Invite = z.output<typeof A.AdminInvite>;

/** As `A.AdminInviteRequest` takes it. */
const MAX_INSTITUTION = 200;

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : '–');

async function send(path: string, body?: unknown): Promise<void> {
  const res = await fetch(`/api/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const answer = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(answer?.error?.message ?? `request failed (${res.status})`);
  }
}

/**
 * Invites on the admin board (issue #276): let in one address whose domain
 * isn't on the institution list, with the institution its account will show,
 * and revoke an invite not yet used. Through `POST /admin/invites` and
 * `POST /admin/invites/{id}/revoke`; the list is `GET /admin/invites`, read by
 * the page.
 */
export function AdminInvites({ items }: { items: Invite[] }) {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [institution, setInstitution] = useState('');
  const [expires, setExpires] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);

  async function run(action: () => Promise<void>, done?: string) {
    setBusy(true);
    setError(null);
    setSent(null);
    try {
      await action();
      if (done) setSent(done);
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function invite(e: React.FormEvent) {
    e.preventDefault();
    const address = email.trim().toLowerCase();
    if (hasSubaddress(address)) return setError(SUBADDRESS_REFUSED);
    // The end of the chosen day, in UTC.
    const expiresAt = expires ? new Date(`${expires}T23:59:59Z`).toISOString() : null;
    void run(async () => {
      await send('/admin/invites', { email: address, institution: institution.trim(), expiresAt });
      setEmail('');
      setInstitution('');
      setExpires('');
    }, `Invited ${address}: we mailed them a sign-up link.`);
  }

  return (
    <section aria-labelledby="invites">
      <SectionHeading id="invites" as="h2">
        Invites
      </SectionHeading>
      <p className="text-[15px] text-subtle">
        Let in one address whose domain isn’t on the institution list. Its account shows the institution you give, and
        trades like any other. Others on its domain still can’t sign up.
      </p>
      <form onSubmit={invite} className="mt-2 grid gap-x-4 sm:grid-cols-[2fr_2fr_1fr_auto] sm:items-end">
        <Field label="Email">
          <Input
            type="email"
            required
            maxLength={254}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="mt-1 w-full"
          />
        </Field>
        <Field label="Institution its account shows">
          <Input
            required
            maxLength={MAX_INSTITUTION}
            value={institution}
            onChange={(e) => setInstitution(e.target.value)}
            className="mt-1 w-full"
          />
        </Field>
        <Field label="Expires (optional)">
          <Input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} className="mt-1 w-full" />
        </Field>
        <Button type="submit" size="md" disabled={busy || !email.trim() || !institution.trim()} className="mt-2.5">
          Invite
        </Button>
      </form>
      {error && <Note ok={false}>{error}</Note>}
      {sent && <Note ok>{sent}</Note>}

      {items.length === 0 ? (
        <EmptyState>No invites yet.</EmptyState>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <Table>
            <TableCaption>
              <b>The newest 200.</b> A used invite admits its address for good; a revoked or expired one, nobody.
            </TableCaption>
            <thead>
              <tr>
                <Th>Email</Th>
                <Th>Institution</Th>
                <Th>State</Th>
                <Th>Invited</Th>
                <Th>Expires</Th>
                <Th>Account</Th>
                <Th />
              </tr>
            </thead>
            <TableBody>
              {items.map((i) => (
                <tr key={i.id}>
                  <Td className="break-all">{i.email}</Td>
                  <Td>{i.institution}</Td>
                  <Td>
                    <Badge tone={i.state === 'open' || i.state === 'used' ? 'muted' : 'down'}>{i.state}</Badge>
                  </Td>
                  <Td>
                    {day(i.createdAt)}
                    {i.invitedBy && ` by @${i.invitedBy}`}
                  </Td>
                  <Td>{day(i.expiresAt)}</Td>
                  <Td>{i.usedBy ? <Link href={`/u/${i.usedBy}`}>@{i.usedBy}</Link> : '–'}</Td>
                  <Td>
                    {i.state === 'open' && (
                      <ConfirmDialog
                        title={
                          <>
                            Revoke the invite for <span className="wrap-anywhere">{i.email}</span>?
                          </>
                        }
                        description="The address can no longer sign up, unless you invite it again."
                        confirm="Revoke"
                        onConfirm={() => void run(() => send(`/admin/invites/${i.id}/revoke`))}
                      >
                        <Button size="sm" variant="ghost" disabled={busy}>
                          Revoke
                        </Button>
                      </ConfirmDialog>
                    )}
                  </Td>
                </tr>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}
