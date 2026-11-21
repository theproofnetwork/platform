import { renderMail, type RenderedMail } from './mail-html';

/** How much of the comment a mention mail quotes. */
export const MENTION_QUOTE_CHARS = 800;

export interface MentionMail {
  /** The mentioner as the page shows them: display name and handle. */
  from: { displayName: string; handle: string };
  /** The recipient's handle. */
  to: string;
  /** The market's problem title. */
  title: string;
  body: string;
  /** Absolute: where the discussion is read. */
  url: string;
  /** Absolute: where the mail is turned off. */
  settingsUrl: string;
}

/** The mail a `@` mention sends. It quotes the comment as posted (raw Markdown), cut. */
export function renderMentionMail(m: MentionMail): RenderedMail {
  const title = m.title.length > 90 ? `${m.title.slice(0, 89).trimEnd()}…` : m.title;
  const body = m.body.length > MENTION_QUOTE_CHARS ? `${m.body.slice(0, MENTION_QUOTE_CHARS).trimEnd()}…` : m.body;
  const who = `${m.from.displayName} (@${m.from.handle})`;
  const lead = `${who} mentioned you in the discussion of`;
  return renderMail({
    siteUrl: new URL(m.url).origin,
    subject: `${m.from.displayName} mentioned you on “${title}”`,
    title: 'You were mentioned',
    byline: m.title,
    blocks: [
      { kind: 'p', text: `${lead} this market:`, plain: `${lead}\n\n  ${m.title}` },
      { kind: 'quote', text: body },
      { kind: 'link', label: 'Read and reply', url: m.url, plain: `Read and reply: ${m.url}` },
    ],
    notes: [
      `You get this because someone wrote @${m.to} on proofexchange.`,
      `To stop these emails, go to ${m.settingsUrl}`,
    ],
  });
}
