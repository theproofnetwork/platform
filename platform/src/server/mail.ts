import { Resend } from 'resend';

/**
 * Outbound email, in one place, through Resend, as in acceptodds:
 * deliverability from a single origin IP is a losing battle.
 *
 * With `RESEND_API_KEY` unset, outside production, mail is not sent: it is
 * kept in an in-process outbox and printed to the server log, so mail works
 * in dev and in tests. In production a missing key is an error, never a
 * silent drop.
 */

export interface Mail {
  to: string;
  subject: string;
  text: string;
  /** Made with the text by `lib/mail-html.ts` `renderMail`, never without it. */
  html: string;
  /** Extra headers, such as `List-Unsubscribe` (RFC 8058) on mail people can turn off. */
  headers?: Record<string, string>;
  /** Where a reply goes, when not to `MAIL_FROM`. */
  replyTo?: string;
}

const outbox: Mail[] = [];

/** Mail "sent" without Resend, newest last. Dev and tests only. */
export function devOutbox(): readonly Mail[] {
  return outbox;
}

export function clearDevOutbox(): void {
  outbox.length = 0;
}

let client: Resend | undefined;

/** Control characters (CR and LF among them) and line separators, which have no place in a header. */
const NOT_IN_A_HEADER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/** A header value on one line: what a subject or name holds can never start a header of its own. */
export function headerValue(value: string): string {
  return value.replace(NOT_IN_A_HEADER, ' ').trim();
}

/** Every header value of `mail` on one line (issue #94); the body is left as it is. */
function withSafeHeaders(mail: Mail): Mail {
  return {
    ...mail,
    to: headerValue(mail.to),
    subject: headerValue(mail.subject),
    ...(mail.replyTo !== undefined ? { replyTo: headerValue(mail.replyTo) } : {}),
    ...(mail.headers
      ? { headers: Object.fromEntries(Object.entries(mail.headers).map(([k, v]) => [headerValue(k), headerValue(v)])) }
      : {}),
  };
}

export async function sendMail(unsafe: Mail): Promise<void> {
  const mail = withSafeHeaders(unsafe);
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('RESEND_API_KEY is not set; refusing to drop mail in production');
    }
    outbox.push(mail);
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      console.info(`[mail:dev] to=${mail.to} subject=${JSON.stringify(mail.subject)}\n${mail.text}`);
    }
    return;
  }

  const from = process.env.MAIL_FROM;
  if (!from) throw new Error('MAIL_FROM is not set');
  client ??= new Resend(key);
  // With the HTML part, so no client has to find (and cut) a long link in wrapped text (`lib/mail-html.ts`).
  const { error } = await client.emails.send({
    from,
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    html: mail.html,
    ...(mail.headers ? { headers: mail.headers } : {}),
    ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
  });
  if (error) throw new Error(`resend: ${error.message}`);
}
