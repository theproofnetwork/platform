import { renderMail, type RenderedMail } from './mail-html';

/**
 * The mails to the holders and followers of a problem (issue #94,
 * `server/market-mails.ts`): a proof was submitted on it, or some of its
 * markets resolved. Pure; the server fills in who, what and the links.
 */

/** What every market mail ends with: why it came, and two ways to stop it. */
export interface MarketMailFooter {
  /** Absolute: turns these mails off without signing in. */
  unsubscribeUrl: string;
  /** Absolute: where the setting is. */
  settingsUrl: string;
}

export interface SubmissionMail extends MarketMailFooter {
  /** The problem's title and its short id, `P123`. */
  title: string;
  problemId: string;
  /** Who submitted it, as the page shows them. */
  by: { displayName: string; handle: string };
  /** Absolute: the submission's page. */
  url: string;
}

export interface ResolutionMail extends MarketMailFooter {
  title: string;
  problemId: string;
  /** The markets of the problem that resolved, each by its label (`by 31 Jan 2027`). */
  markets: { label: string; outcome: 'yes' | 'no' }[];
  /** Absolute: the problem's page. */
  url: string;
}

function short(title: string): string {
  return title.length > 90 ? `${title.slice(0, 89).trimEnd()}…` : title;
}

function notes(m: MarketMailFooter): string[] {
  return [
    'You get this because you hold shares in a market of this problem or follow it on qedmarket.',
    `To stop these emails, open ${m.unsubscribeUrl}`,
    `or turn them off at ${m.settingsUrl}`,
  ];
}

export function renderSubmissionMail(m: SubmissionMail): RenderedMail {
  const who = `${m.by.displayName} (@${m.by.handle})`;
  const lead = `${who} submitted a proof of ${m.problemId}, “${m.title}”.`;
  return renderMail({
    siteUrl: new URL(m.url).origin,
    subject: `A proof was submitted on “${short(m.title)}”`,
    title: 'A proof was submitted',
    byline: m.title,
    blocks: [
      { kind: 'p', text: lead },
      {
        kind: 'p',
        text: 'It is being checked now. If it passes, the markets it was submitted in time for resolve YES.',
      },
      { kind: 'link', label: 'See the submission', url: m.url, plain: `See the submission: ${m.url}` },
    ],
    notes: notes(m),
  });
}

export function renderResolutionMail(m: ResolutionMail): RenderedMail {
  const one = m.markets.length === 1 ? m.markets[0] : null;
  const subject = one
    ? `“${short(m.title)}” ${one.label} resolved ${one.outcome.toUpperCase()}`
    : `${m.markets.length} markets on “${short(m.title)}” resolved`;
  const lead = one
    ? `The market ${m.problemId} “${m.title}” ${one.label} resolved ${one.outcome.toUpperCase()}.`
    : `${m.markets.length} markets of ${m.problemId}, “${m.title}”, resolved.`;
  return renderMail({
    siteUrl: new URL(m.url).origin,
    subject,
    title: one ? 'A market resolved' : 'Markets resolved',
    byline: m.title,
    blocks: [
      { kind: 'p', text: lead },
      {
        kind: 'table',
        caption: 'How they resolved.',
        columns: [{ label: 'Market' }, { label: 'Outcome' }],
        rows: m.markets.map((r) => [
          { text: r.label },
          { text: r.outcome.toUpperCase(), tone: r.outcome === 'yes' ? 'up' : 'down' },
        ]),
        plain: m.markets.map((r) => `  ${r.label}: ${r.outcome.toUpperCase()}`).join('\n'),
      },
      {
        kind: 'link',
        label: 'See the problem',
        url: m.url,
        plain: `See the problem: ${m.url}`,
      },
    ],
    notes: notes(m),
  });
}
