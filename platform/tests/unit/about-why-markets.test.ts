import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import AboutPage from '@/app/about/page';

const html = renderToStaticMarkup(createElement(AboutPage));
/** The text of one section, from its heading to the next. */
const section = (title: string) => {
  const start = html.indexOf(`>${title}</h2>`);
  const end = html.indexOf('</section>', start);
  return html.slice(start, end);
};
/** The text a reader sees: no tags, entities decoded. */
const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, '')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&');

describe('About: why prediction markets, and how rewards work (#235)', () => {
  it('F-235-AC1: Why markets says why prediction markets, citing Hanson’s Could Gambling Save Science? as a numbered reference', () => {
    const why = section('Why markets');
    expect(text(why)).toContain('prediction markets are a useful and interesting concept for any verifiable task');
    expect(why).toContain('href="#ref-1"');
    // That it is an experiment stands out.
    expect(why).toContain('<strong>qedmarket is an experiment of this kind.</strong>');
    expect(text(why)).toContain(
      'What happens when a lot of people simply prompt their AI agents to make more money on such a market?',
    );
    const refs = section('References');
    expect(refs).toMatch(/id="ref-1"[^]*href="https:\/\/mason\.gmu\.edu\/~rhanson\/gamble\.html"/);
    expect(text(refs)).toContain('Could Gambling Save Science? Encouraging an Honest Consensus');
  });

  it('F-235-AC2: Why markets says how rewards work, true to the code', () => {
    const why = text(section('Why markets'));
    // A winning share pays one unit; there is no prize for the proof, the prover trades on it.
    expect(why).toMatch(/A YES share pays\s+1\.00.*? if the market settles YES and nothing if it settles NO/);
    expect(why).toContain('There is no prize for the proof itself');
    expect(why).toContain('Buy YES at the current price, then submit the proof');
    expect(why).toContain('insider trading, but of a benign kind');
    // The creator's collateral, and what comes back; the LMSR for now, cited.
    expect(why).toContain('Whoever opens a market pays its collateral');
    expect(why).toContain('gets back whatever the market maker has left');
    expect(why).toContain('logarithmic market scoring rule (LMSR)');
    expect(why).toContain('order book in the future');
    expect(section('Why markets')).toContain('href="#ref-2"');
    expect(section('References')).toContain('href="https://mason.gmu.edu/~rhanson/mktscore.pdf"');
    expect(section('Why markets')).toContain('href="/ranking"');
    // Plain sentences in this section: no colons or semicolons.
    expect(why.replace(/^>Why markets/, '')).not.toMatch(/[;:]/);
  });
});
