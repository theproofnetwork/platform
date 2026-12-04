import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Parameters } from '@/lib/contract/parameters';
import { dueFromLocal, type CreateVerifier } from '@/lib/create-market';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => '/create',
}));
const { AnotherForm, CreateIntro, NewForm } = await import('@/app/create/CreateLive');

/** Issue #388: the create flow, reviewed as a new person would walk it. */

const FIELDS = Parameters.parse({
  challenge: { fields: { module: { type: 'string', label: 'Module', format: 'lean_module' } } },
}).challenge.fields;
const lean: CreateVerifier = {
  id: 'v1',
  slug: 'lean',
  name: 'Lean',
  description: null,
  source: 'required',
  fields: FIELDS,
  checks: false,
  state: 'ready',
  card: {
    slug: 'lean',
    name: 'Lean',
    repoUrl: 'https://github.com/x/y',
    commit: 'ab'.repeat(20),
    folder: 'verifiers/lean',
    official: true,
    versions: {},
  },
};

const iso = (local: string) => (dueFromLocal(local, new Date('2020-01-01')) as { dueAt: string }).dueAt;

function another(due: string, dues: string[]) {
  return renderToStaticMarkup(
    createElement(AnotherForm, {
      problem: { id: 'p1', number: 100 },
      targets: [
        { challengeId: 'c1', title: 'One', verifier: 'Lean', ready: true, deprecated: false, checks: false, dues },
      ],
      disabled: false,
      signedOut: false,
      kept: { challengeId: 'c1', due, slug: '' },
    }),
  );
}

describe('F-388: the create flow', () => {
  it('another market: a due date the statement already has is said at once, and Open is off', () => {
    const html = another('2031-01-01T00:00', [iso('2031-01-01T00:00')]);
    expect(html).toContain('A market on this statement is already due at that time. Pick another due date.');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Open market<\/button>/);
  });

  it('another market: a free due date is left alone, with no note and Open on', () => {
    const html = another('2031-01-01T00:00', [iso('2031-01-01T00:01'), iso('2032-01-01T00:00')]);
    expect(html).not.toContain('already due at that time');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Open market<\/button>/);
    expect(html).not.toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  });

  it('the heading for another market is a sentence, like the page’s others', () => {
    expect(renderToStaticMarkup(createElement(CreateIntro, { add: true }))).toContain('Add a due date');
    expect(renderToStaticMarkup(createElement(CreateIntro, { add: false }))).toContain('Open a market');
  });

  it('the repository field shows a pinned file link, which fills the commit and the module', () => {
    const html = renderToStaticMarkup(createElement(NewForm, { verifiers: [lean], disabled: false, signedOut: false }));
    expect(html).toContain('placeholder="https://github.com/you/repo/blob/&lt;commit&gt;/File.lean"');
  });
});
