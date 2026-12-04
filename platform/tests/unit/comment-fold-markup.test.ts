import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, prefetch() {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

const { Comments } = await import('@/app/problems/[slug]/Comments');
type CommentJson = import('@/app/problems/[slug]/Comments').CommentJson;

function comment(id: string, parentId: string | null, over: Partial<CommentJson> = {}): CommentJson {
  return {
    id,
    url: `https://example.test/comments/${id}`,
    parentId,
    body: `Body of ${id}`,
    createdAt: '2026-12-01T10:00:00.000Z',
    replyCount: 0,
    agent: false,
    mentions: [],
    reactions: [],
    score: 0,
    myVote: 0,
    removed: false,
    author: {
      handle: `user${id}`,
      displayName: `User ${id}`,
      url: `https://example.test/u/user${id}`,
      isBot: false,
      official: false,
      banned: false,
      isYou: false,
      stake: [],
    },
    ...over,
  };
}

/** A discussion of one thread: P, its reply C (score -6, so it starts folded), and C's reply G. */
function discussion(): string {
  const initial = {
    comments: [comment('P', null, { replyCount: 1 })],
    replies: [comment('C', 'P', { replyCount: 1, score: -6 }), comment('G', 'C')],
    nextCursor: null,
    total: 3,
  };
  return renderToStaticMarkup(
    createElement(Comments, {
      problemId: 'problem-1',
      initial,
      viewer: { signedIn: true, handle: 'someone', isAdmin: false },
      version: 0,
    }),
  );
}

/** Each comment's `<details>` up to the next one: nested in document order, so a comment's own part comes first. */
function parts(html: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const part of html.split('<details').slice(1)) {
    const id = /Body of (\w+)|@user(\w+)/.exec(part);
    if (id) found[(id[1] ?? id[2])!] = `<details${part}`;
  }
  return found;
}

describe('the fold control of a comment (#365)', () => {
  const html = discussion();
  const by = parts(html);

  it('F-365-fold-place: every comment is its own <details>, each inside its parent’s', () => {
    expect(html.match(/<details/g)).toHaveLength(3);
    expect(html.match(/<\/details>/g)).toHaveLength(3);
    // Nested: P's is the outermost, C's inside it, G's inside C's, and each one closes before its parent does.
    const depths: number[] = [];
    let depth = 0;
    for (const tag of html.match(/<details|<\/details>/g)!) {
      depth += tag === '<details' ? 1 : -1;
      if (tag === '<details') depths.push(depth);
    }
    expect(depths).toEqual([1, 2, 3]);
    expect(depth).toBe(0);
  });

  it('F-365-fold-place: the control is the first thing in the comment, before its body and every other control', () => {
    for (const id of ['P', 'C', 'G']) {
      const part = by[id]!;
      // Right after the opening tag of the <details>, nothing else comes first.
      expect(/^<details[^>]*><summary/.test(part)).toBe(true);
      const summary = part.indexOf('<summary');
      expect(summary).toBeGreaterThan(-1);
      for (const other of ['<button', '<a ', '<input', '<textarea', '<select']) {
        const i = part.indexOf(other);
        if (i !== -1) expect(i, `${other} comes after the fold control of ${id}`).toBeGreaterThan(summary);
      }
      // The body (not folded away: the closed comments' markup is still in the page) comes after it.
      expect(part.indexOf(`Body of ${id}`)).toBeGreaterThan(summary);
    }
  });

  it('F-365-fold-place: it sits on the left, where the folded line has its [+]', () => {
    const open = /<summary[^>]*>/.exec(by.P!)![0];
    expect(open).toContain('group-open/fold:left-0');
    expect(open).not.toContain('right-0');
    // The [+] comes first in the folded line and the [–] is the only thing in the open one.
    expect(by.C!).toMatch(/<summary[^>]*>.*?\[–\].*?\[\+\]/s);
    // The author's line leaves room for it on the left.
    expect(by.P!).toMatch(/class="[^"]*\bpl-9\b[^"]*"[^>]*><a /);
    expect(html).not.toContain('pr-9');
  });

  it('F-365-fold-place: it is a labelled control that says whether the comment is open', () => {
    const p = /<summary[^>]*>/.exec(by.P!)![0];
    expect(p).toContain('aria-expanded="true"');
    expect(p).toContain('aria-label="Fold the comment by @userP and its replies"');
    // C starts folded, for its score: collapsed, and its label says what it would show.
    const c = /<summary[^>]*>/.exec(by.C!)![0];
    expect(c).toContain('aria-expanded="false"');
    expect(c).toContain('aria-label="Show the comment by @userC and its replies (−6 points, 1 reply)"');
    // A comment without replies has no replies to name.
    const g = /<summary[^>]*>/.exec(by.G!)![0];
    expect(g).toContain('aria-label="Fold the comment by @userG"');
    // A target at least as big as the old [–]: the text with 8px at its side, 32px tall, as the folded line is.
    expect(p).toContain('group-open/fold:pr-2');
    expect(p).toContain('pt-2.5');
    expect(p).toContain('pb-1.5');
  });

  it('F-365-fold-nest: each comment starts with its own flag: a folded reply does not fold its parent or its reply', () => {
    expect(/^<details open=""/.test(by.P!)).toBe(true);
    expect(/^<details open=""/.test(by.C!)).toBe(false);
    expect(/^<details open=""/.test(by.G!)).toBe(true);
  });
});
