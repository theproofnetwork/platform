import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MySubmissions, type MySubmission } from '@/components/MySubmissions';

const base: MySubmission = {
  id: 's1',
  url: 'https://qedmarket.test/submissions/s1',
  challengeId: 'c',
  verifierId: 'v',
  submitter: 'dev',
  locator: { git: { repoUrl: 'https://github.com/dev/proofs', commit: 'a'.repeat(40) }, params: {} },
  snapshot: null,
  sources: null,
  sourceUrl: null,
  status: 'queued',
  reason: null,
  message: null,
  evidenceUrl: null,
  createdAt: '2026-11-28T09:00:00.000Z',
  countsAt: '2026-11-28T09:00:00.000Z',
  decidedAt: null,
};

describe('#78: a person’s own submissions, on the portfolio and a problem’s page', () => {
  it('lists each with its status and commit, and its problem where asked', () => {
    const items: MySubmission[] = [
      { ...base, problem: { number: 101, slug: 'collatz', title: 'Collatz' } },
      { ...base, id: 's2', status: 'rejected', reason: 'sorry', decidedAt: '2026-11-28T10:00:00.000Z' },
    ];
    const html = renderToStaticMarkup(createElement(MySubmissions, { items, showProblem: true }));
    expect(html).toContain('/submissions/s1');
    expect(html).toContain('dev/proofs@aaaaaaa');
    expect(html).toContain('/problems/101');
    expect(html).toContain('(sorry)');
    // On a problem's page there is no problem column.
    expect(renderToStaticMarkup(createElement(MySubmissions, { items }))).not.toContain('Problem</th>');
  });
});
