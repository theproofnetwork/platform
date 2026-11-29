import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SolvedMark } from '@/app/problems/[slug]/SolvedMark';
import type { SubmissionJson } from '@/lib/submissions';

const proof: SubmissionJson = {
  id: 's1',
  url: 'https://qedmarket.test/submissions/s1',
  challengeId: 'c1',
  verifierId: 'v1',
  submitter: 'ada',
  locator: { git: { repoUrl: 'https://github.com/ada/proofs', commit: 'a'.repeat(40) }, params: {} },
  snapshot: null,
  sources: null,
  sourceUrl: null,
  status: 'passed',
  reason: 'ok',
  message: null,
  evidenceUrl: null,
  createdAt: '2026-11-20T10:00:00.000Z',
  countsAt: '2026-11-20T10:00:00.000Z',
  decidedAt: '2026-11-20T10:30:00.000Z',
};

describe('#78: a solved problem says so beside its title', () => {
  it('shows "Proved" with the verified day, the details in a hover card', () => {
    const html = renderToStaticMarkup(
      createElement(SolvedMark, { proof, verifier: null, submissions: '/problems/1/submit' }),
    );
    expect(html).toContain('Proved 20 Nov 2026');
    // A hover card (Radix Popover), closed until hovered or tapped.
    expect(html).toContain('aria-haspopup="dialog"');
  });
});
