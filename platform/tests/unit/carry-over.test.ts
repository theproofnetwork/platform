import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MarketJson } from '@/components/market-types';
import { Parameters, type Fields } from '@/lib/contract/parameters';
import type { CreateVerifier } from '@/lib/create-market';
import {
  anotherDraft,
  commentDraft,
  createDraft,
  DRAFT_MAX_CHARS,
  DRAFT_TTL_MS,
  saveDraft,
  submitDraft,
  takeDraft,
} from '@/lib/drafts';
import { MAX_COMMENT_LENGTH } from '@/lib/comment-limits';
import { authHref, returnHere } from '@/lib/return-to';

/**
 * #140's review of #92: every sign-in comes back to the page it was clicked
 * on, and what a signed-out visitor started (a comment, a submission, a new
 * market, follow) is there again after it: filled in, never done.
 */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => '/problems/100',
}));
const { SignInLink } = await import('@/components/SignInLink');
const { CommentForm } = await import('@/app/problems/[slug]/Comments');
const { SubmitForm } = await import('@/app/problems/[slug]/submit/SubmitLive');
const { NewForm, AnotherForm } = await import('@/app/create/CreateLive');
const { FollowButton, followOffered, FOLLOW_PARAM } = await import('@/app/problems/[slug]/FollowButton');

const SHA = 'ab'.repeat(20);
const FIELDS: Fields = Parameters.parse({
  challenge: {
    fields: {
      module: { type: 'string', label: 'Module', format: 'lean_module' },
      strict: { type: 'boolean', label: 'Strict', optional: true },
    },
  },
}).challenge.fields;
const lean: CreateVerifier = {
  id: 'v1',
  slug: 'lean',
  name: 'Lean',
  description: null,
  source: 'required',
  fields: FIELDS,
  checks: true,
  state: 'ready',
  card: {
    slug: 'lean',
    name: 'Lean',
    repoUrl: 'https://github.com/x/y',
    commit: SHA,
    folder: 'verifiers/lean',
    official: true,
    versions: {},
  },
};

/** A `Storage` in memory, for the drafts. */
function memory() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const nextOf = (html: string, text: string) => {
  const m = new RegExp(`href="([^"]*)"[^>]*>${text}<`).exec(html);
  return m ? new URL(m[1].replaceAll('&amp;', '&'), 'http://x').searchParams.get('next') : undefined;
};

describe('I92: sign-in returns to the page it was clicked on (#140)', () => {
  it('keeps the page’s path and query, with what the page adds', () => {
    expect(returnHere('/problems/100?market=a&comment=c')).toBe('/problems/100?market=a&comment=c');
    expect(returnHere('/problems/100?market=a', { follow: 'p1', market: null })).toBe('/problems/100?follow=p1');
    expect(returnHere('/')).toBe('/');
  });

  it('on an auth page, passes on the `next` that page has', () => {
    expect(returnHere('/sign-up?next=%2Fproblems%2F100')).toBe('/problems/100');
    expect(returnHere('/sign-in?next=%2F%2Fevil.example')).toBe('/');
    expect(returnHere('/verify-email')).toBe('/');
  });

  it.each([['//evil.example/x'], ['https://evil.example/x'], ['/\\evil.example'], ['javascript:alert(1)']])(
    'refuses a foreign return address %j',
    (raw) => {
      expect(returnHere(raw)).toBe('/');
      expect(authHref('/sign-in', returnHere(raw))).toBe('/sign-in');
    },
  );

  it('drops a query too long for sign-in, keeping the path and what the page adds', () => {
    expect(returnHere(`/problems/100?q=${'x'.repeat(2500)}`, { follow: 'p1' })).toBe('/problems/100?follow=p1');
  });

  it('SignInLink (the navbar’s, the trade box’s) links back to the page, or to sign-up', () => {
    const html = renderToStaticMarkup(createElement(SignInLink, null, 'Sign in'));
    expect(html).toContain('href="/sign-in?next=%2Fproblems%2F100"');
    const up = renderToStaticMarkup(createElement(SignInLink, { page: '/sign-up', params: { follow: 'p1' } }, 'Up'));
    expect(up).toContain(`href="/sign-up?next=${encodeURIComponent('/problems/100?follow=p1')}"`);
  });
});

describe('I92: drafts kept in the browser through sign-in (#140)', () => {
  it('come back once, then are gone', () => {
    const s = memory();
    expect(saveDraft('k', { body: 'hi' }, s, 1000)).toBe(true);
    expect(takeDraft('k', commentDraft, s, 2000)).toBe('hi');
    expect(takeDraft('k', commentDraft, s, 2000)).toBeNull();
  });

  it('drop what is older than a day, dated in the future, not JSON, or too large to keep', () => {
    const s = memory();
    saveDraft('old', { body: 'hi' }, s, 0);
    expect(takeDraft('old', commentDraft, s, DRAFT_TTL_MS + 1)).toBeNull();
    saveDraft('soon', { body: 'hi' }, s, 5000);
    expect(takeDraft('soon', commentDraft, s, 1000)).toBeNull();
    s.setItem('qed:draft:bad', '{not json');
    expect(takeDraft('bad', commentDraft, s)).toBeNull();
    expect(saveDraft('big', { body: 'x'.repeat(DRAFT_MAX_CHARS) }, s)).toBe(false);
    expect(s.m.has('qed:draft:big')).toBe(false);
  });

  it('survive storage that throws (private browsing) and no storage at all', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(saveDraft('k', { body: 'hi' }, broken)).toBe(false);
    expect(takeDraft('k', commentDraft, broken)).toBeNull();
    expect(saveDraft('k', { body: 'hi' }, null)).toBe(false);
    expect(takeDraft('k', commentDraft, null)).toBeNull();
  });

  it('a comment: text within the comment limit, not blank', () => {
    expect(commentDraft({ body: 'Is the price right?' })).toBe('Is the price right?');
    for (const bad of [{ body: '   ' }, { body: 'x'.repeat(MAX_COMMENT_LENGTH + 1) }, { body: 3 }, 'hi', null, []])
      expect(commentDraft(bad)).toBeNull();
  });

  it('a submission: a GitHub repository and a full commit hash, each dropped if it isn’t one', () => {
    expect(submitDraft({ repo: 'https://github.com/me/proof', commit: SHA })).toEqual({
      repo: 'https://github.com/me/proof',
      commit: SHA,
    });
    expect(submitDraft({ repo: `https://github.com/me/proof/commit/${SHA}`, commit: '' })?.repo).toBe(
      `https://github.com/me/proof/commit/${SHA}`,
    );
    expect(submitDraft({ repo: 'javascript:alert(1)', commit: SHA })).toEqual({ repo: '', commit: SHA });
    expect(submitDraft({ repo: 'https://evil.example/me/proof', commit: 'abc' })).toBeNull();
    expect(submitDraft({ repo: 'http://github.com/me/proof', commit: 'z'.repeat(40) })).toBeNull();
    expect(submitDraft(null)).toBeNull();
  });

  it('a new market: only a verifier on offer, only its fields, each value checked', () => {
    const kept = createDraft(
      {
        verifier: 'lean',
        title: 'Twin primes',
        description: 'Why',
        repo: 'https://github.com/me/stmts',
        commit: SHA,
        inputs: { module: 'Stmts', strict: true, other: 'x', __proto__: 'y' },
        due: '2030-01-31T23:59',
        slug: 'twin-2030',
      },
      [lean],
    );
    expect(kept).toEqual({
      verifier: 'lean',
      title: 'Twin primes',
      description: 'Why',
      repo: 'https://github.com/me/stmts',
      commit: SHA,
      inputs: { module: 'Stmts', strict: true },
      due: '2030-01-31T23:59',
      slug: 'twin-2030',
    });
    expect(createDraft({ verifier: 'other' }, [lean])).toBeNull();
    const bad = createDraft(
      {
        verifier: 'lean',
        title: 'x'.repeat(301),
        repo: 'ftp://x',
        commit: 'nope',
        inputs: { module: { a: 1 } },
        due: 'tomorrow',
        slug: 'Bad Slug',
      },
      [lean],
    );
    expect(bad).toEqual({
      verifier: 'lean',
      title: '',
      description: '',
      repo: '',
      commit: '',
      inputs: {},
      due: '',
      slug: '',
    });
  });

  it('another due date: only a statement the problem has', () => {
    expect(anotherDraft({ challengeId: 'c1', due: '2031-01-01T00:00', slug: '' }, ['c1'])).toEqual({
      challengeId: 'c1',
      due: '2031-01-01T00:00',
      slug: '',
    });
    expect(anotherDraft({ challengeId: 'c2', due: '2031-01-01T00:00' }, ['c1'])).toBeNull();
  });
});

describe('I92: the forms come back filled in, to send or not (#140)', () => {
  const noop = () => {};

  it('the comment box, with what was written', () => {
    const html = renderToStaticMarkup(
      createElement(CommentForm, {
        problemId: 'p1',
        you: 'me',
        handles: new Set<string>(),
        onPosted: noop,
        kept: 'Is the price right?',
      }),
    );
    expect(html).toContain('Is the price right?</textarea>');
    expect(html).toMatch(/<button[^>]*>Post<\/button>/);
  });

  it('signed out, the comment box can be written in, and "Sign in to post" comes back to the page', () => {
    const html = renderToStaticMarkup(
      createElement(CommentForm, {
        problemId: 'p1',
        you: null,
        handles: new Set<string>(),
        onPosted: noop,
        signedOut: true,
      }),
    );
    expect(html).toContain('<textarea');
    expect(nextOf(html, 'Sign in to post')).toBe('/problems/100');
    expect(html).not.toMatch(/>Post<\/button>/);
  });

  const target = {
    challengeId: 'c1',
    verifierId: 'v1',
    open: [{ id: 'm1' } as MarketJson],
    markets: [{ id: 'm1' } as MarketJson],
  };

  const methods = {
    repository: {
      source: 'repository' as const,
      entrypoint: 'verify',
      fields: {},
      presentation: { label: 'A repository' },
    },
  };

  it('the submission form, with the repository and commit', () => {
    const html = renderToStaticMarkup(
      createElement(SubmitForm, {
        problemId: 'p1',
        target,
        methods,
        signedOut: false,
        kept: { repo: 'https://github.com/me/proof', commit: SHA },
      }),
    );
    expect(html).toContain('value="https://github.com/me/proof"');
    expect(html).toContain(`value="${SHA}"`);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Submit proof<\/button>/);
  });

  it('signed out, the submission form can be filled in, and "Sign in to submit" comes back to the page', () => {
    const html = renderToStaticMarkup(createElement(SubmitForm, { problemId: 'p1', target, methods, signedOut: true }));
    expect(html).toContain('name="repository"');
    expect(nextOf(html, 'Sign in to submit')).toBe('/problems/100');
    expect(html).not.toContain('>Submit proof<');
  });

  it('the open-market form, with every field kept', () => {
    const html = renderToStaticMarkup(
      createElement(NewForm, {
        verifiers: [lean],
        disabled: false,
        signedOut: false,
        kept: {
          verifier: 'lean',
          title: 'Twin primes',
          description: 'Why it matters',
          repo: 'https://github.com/me/stmts',
          commit: SHA,
          inputs: { module: 'Stmts' },
          due: '2030-01-31T23:59',
          slug: 'twin-2030',
        },
      }),
    );
    for (const v of ['Twin primes', 'https://github.com/me/stmts', SHA, 'Stmts', '2030-01-31T23:59'])
      expect(html).toContain(`value="${v}"`);
    // F-171-AC9: no custom URL any more; a slug kept in an old draft is not offered.
    expect(html).not.toContain('twin-2030');
    expect(html).not.toContain('Custom URL');
    expect(html).toContain('Why it matters</textarea>');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Open market<\/button>/);
  });

  it('signed out, the open-market forms ask to sign in instead of opening', () => {
    const html = renderToStaticMarkup(createElement(NewForm, { verifiers: [lean], disabled: false, signedOut: true }));
    expect(nextOf(html, 'Sign in to open')).toBe('/problems/100');
    expect(html).not.toContain('>Open market<');
  });

  it('another due date, with the statement and due date kept, and no custom slug (#171)', () => {
    const targets = [
      { challengeId: 'c1', title: 'One', verifier: 'Lean', ready: true, deprecated: false, checks: false, dues: [] },
      { challengeId: 'c2', title: 'Two', verifier: 'Lean', ready: true, deprecated: false, checks: false, dues: [] },
    ];
    const html = renderToStaticMarkup(
      createElement(AnotherForm, {
        problem: { id: 'p1', number: 100 },
        targets,
        disabled: false,
        signedOut: false,
        kept: { challengeId: 'c2', due: '2031-01-01T00:00', slug: 'two-2031' },
      }),
    );
    expect(html).toMatch(/<option value="1" selected="">Two/);
    expect(html).toContain('value="2031-01-01T00:00"');
    expect(html).not.toContain('two-2031');
  });
});

describe('I92: follow is offered after sign-in, never done by itself (#140)', () => {
  it('signed out, the star signs in and comes back asking to follow this problem', () => {
    const html = renderToStaticMarkup(
      createElement(FollowButton, { problemId: 'p1', initial: false, signedIn: false, count: 3 }),
    );
    const m = /href="([^"]*)"/.exec(html);
    const next = new URL(m![1].replaceAll('&amp;', '&'), 'http://x').searchParams.get('next');
    expect(next).toBe(`/problems/100?${FOLLOW_PARAM}=p1`);
  });

  it('back, the button is offered for that problem only, until pressed or followed', () => {
    expect(followOffered('p1', 'p1', false, false)).toBe(true);
    expect(followOffered('p2', 'p1', false, false)).toBe(false);
    expect(followOffered(null, 'p1', false, false)).toBe(false);
    expect(followOffered('p1', 'p1', true, false)).toBe(false);
    expect(followOffered('p1', 'p1', false, true)).toBe(false);
  });
});
