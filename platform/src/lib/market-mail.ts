import { renderMail, untrustedText, type RenderedMail } from './mail-html';

/**
 * The mail to the holders and followers of a problem when some of its
 * markets resolve (issue #94, `server/market-mails.ts`). Pure; the server
 * fills in what and the links.
 */

/** What the mail ends with: why it came, and two ways to stop it. */
export interface MarketMailFooter {
  /** Absolute: turns these mails off without signing in. */
  unsubscribeUrl: string;
  /** Absolute: where the setting is. */
  settingsUrl: string;
}

export interface ResolutionMail extends MarketMailFooter {
  /** The problem's title and its short id, `P123`. */
  title: string;
  problemId: string;
  /** The markets of the problem that resolved, each by its label (`by 31 Jan 2027`). */
  markets: { label: string; outcome: 'yes' | 'no' }[];
  /** Absolute: the problem's page. */
  url: string;
}

/** How much of a problem's title the mail shows, in its subject and in its body. */
export const SUBJECT_TITLE_CHARS = 90;
export const BODY_TITLE_CHARS = 200;

function notes(m: MarketMailFooter): string[] {
  return [
    'You get this because you held shares in one of these markets or follow the problem on qedmarket.',
    `To stop these emails, open ${m.unsubscribeUrl}`,
    `or turn them off at ${m.settingsUrl}`,
  ];
}

/**
 * The problem's title is anyone's text: it is put on one line, cut, and its URLs broken
 * (`untrustedText`), so the mail carries no link its creator chose.
 */
export function renderResolutionMail(input: ResolutionMail): RenderedMail {
  const m = { ...input, title: untrustedText(input.title, BODY_TITLE_CHARS) };
  // From the title as written: broken text broken again would read `[[.]]`.
  const short = untrustedText(input.title, SUBJECT_TITLE_CHARS);
  const one = m.markets.length === 1 ? m.markets[0] : null;
  const yes = m.markets.filter((r) => r.outcome === 'yes').length;
  const no = m.markets.length - yes;
  // How they resolved, so that a YES is seen in the subject even among others.
  const outcomes = yes === 0 ? ' NO' : no === 0 ? ' YES' : `: ${yes} YES, ${no} NO`;
  const subject = one
    ? `“${short}” ${one.label} resolved ${one.outcome.toUpperCase()}`
    : `${m.markets.length} markets on “${short}” resolved${outcomes}`;
  const lead = one
    ? `The market ${m.problemId} “${m.title}” ${one.label} resolved ${one.outcome.toUpperCase()}.`
    : `${m.markets.length} markets of ${m.problemId}, “${m.title}”, resolved.`;
  return renderMail({
    siteUrl: new URL(m.url).origin,
    subject,
    title: one ? 'A market resolved' : 'Markets resolved',
    byline: m.title,
    blocks: [
      { kind: 'p', text: lead, untrusted: true },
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
