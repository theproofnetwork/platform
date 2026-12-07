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
    expect(text(why)).toContain(
      'prediction markets are an interesting way to organize work on any task whose result can be checked',
    );
    expect(why).toContain('href="#ref-1"');
    // That it is an experiment stands out.
    expect(why).toContain('<strong>qedmarket is an experiment that tests this idea on mathematics.</strong>');
    // The note on other verifiable tasks, on its mark (a tooltip), not at the bottom.
    expect(why).toMatch(
      /role="note" aria-label="Note: The same mechanism [^"]*GPU kernel benchmarks or other crowd-sourced science\."/,
    );
    expect(html).not.toContain('>Notes</h2>');
    expect(text(why)).toContain(
      'What happens when a lot of people simply prompt their AI agents to make more money on such a market?',
    );
    // Under the title, after Hanson's question about science.
    expect(html).toMatch(
      /<\/h1>(?:<div[^>]*><a[^>]*>Changelog<\/a><\/div>)?<\/div><p[^>]*>Could gambling save mathematics\?<span[^>]*>We know the question is provocative\./,
    );
    expect(text(html)).toContain('how to coordinate large-scale collaborative research');
    const refs = section('References');
    expect(refs).toMatch(/id="ref-1"[^]*href="https:\/\/mason\.gmu\.edu\/~rhanson\/gamble\.html"/);
    expect(text(refs)).toContain('Could Gambling Save Science? Encouraging an Honest Consensus');
  });

  it('F-235-AC2: Why markets says how rewards work, true to the code', () => {
    const why = text(section('Why markets'));
    // A winning share pays one unit; there is no prize for the proof, the prover trades on it.
    expect(why).toMatch(/A YES share pays\s+1\.00.*? if the market settles YES and nothing if it settles NO/);
    expect(why).toContain('This is also how you are paid for a proof');
    expect(why).toContain('buy YES at the current price and then submit the proof');
    expect(why).toContain('One can think of it as benign insider trading');
    // Both ways to post collateral and who receives what remains.
    expect(why).toContain('one free market creation, funded by the platform');
    expect(why).toContain('For paid markets, the creator posts the collateral');
    expect(why).toContain('Whoever funded the market gets back whatever the market maker has left');
    expect(why).toContain('logarithmic market scoring rule (LMSR)');
    expect(why).toContain('we may replace the LMSR system with an order book system');
    expect(section('Why markets')).toContain('href="#ref-2"');
    expect(section('References')).toContain('href="https://mason.gmu.edu/~rhanson/mktscore.pdf"');
    // Plain sentences in this section: no colons or semicolons.
    expect(why.replace(/^>Why markets/, '')).not.toMatch(/[;:]/);
  });
});
