/**
 * #148: what pages say about the repositories they link to. Verification uses qedmarket's own copy, taken at the
 * pinned commit; GitHub has the original, which may have changed or been deleted since.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SourceNotStored } from '@/app/problems/[slug]/Statement';
import { CopyNote, OriginalLink } from '@/components/OurCopy';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const snapshot = { commit: COMMIT, sha256: '1'.repeat(64), bundleSha256: '2'.repeat(64) };
const note = (props: Partial<Parameters<typeof CopyNote>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(CopyNote, { of: 'submission', commit: COMMIT, snapshot, takenAt: '2026-11-02T10:00:00Z', ...props }),
  );

describe('#148: which copy verification uses', () => {
  it('I148: names the commit, the day the copy was taken and its bundle hash', () => {
    const html = note();
    expect(html).toContain('Verification uses qedmarket’s own copy of this repository at commit');
    expect(html).toContain('<span class="font-mono">0123456</span>');
    expect(html).toContain('taken on 2 Nov 2026 when the proof was submitted');
    expect(html).toContain('2'.repeat(64));
    expect(html).not.toContain('a commit id can’t change');
  });

  it('I148: says the copy is being taken, or that none was kept', () => {
    const copying = note({ snapshot: null, copying: true });
    expect(copying).toContain('qedmarket is taking its own copy of this repository at commit');
    expect(copying).toContain('verification will use that copy');
    const none = note({ snapshot: null, of: 'challenge' });
    expect(none).toContain('qedmarket kept no copy of this repository');
    expect(none).toContain('the challenge is from before copies were kept');
    for (const html of [copying, none]) expect(html).not.toContain('a commit id can’t change');
  });

  it('I148: an original link says what it opens, and links only plain https', () => {
    const html = renderToStaticMarkup(createElement(OriginalLink, { href: 'https://github.com/o/r' }));
    expect(html).toBe(
      '<a href="https://github.com/o/r" target="_blank" rel="noopener noreferrer" class="underline text-muted hover:text-ink" title="The original on GitHub. It may have changed or been deleted since.">original source ↗</a>',
    );
    const odd = renderToStaticMarkup(createElement(OriginalLink, { href: 'javascript:alert(1)' }));
    expect(odd).not.toContain('<a');
    expect(odd).not.toContain('javascript:');
  });
});

describe('#148: a challenge whose source wasn’t kept', () => {
  it('I148: shows its names, says the source isn’t stored, and links the original as such', () => {
    const html = renderToStaticMarkup(
      createElement(SourceNotStored, {
        params: { lean_module: 'Challenges.Collatz', lean_name: '<img src=x onerror=alert(1)>' },
        sourceUrl: 'https://github.com/o/r/blob/abc/Challenges/Collatz.lean',
      }),
    );
    expect(html).toContain('>lean_module<');
    expect(html).toContain('>Challenges.Collatz<');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
    expect(html).toContain('The source of this challenge isn’t stored on qedmarket, so it can’t be shown here.');
    expect(html).toContain('original source ↗</a> on GitHub may have changed or been deleted since.');
  });

  it('I148: without a GitHub file to link, only says the source isn’t stored', () => {
    const html = renderToStaticMarkup(createElement(SourceNotStored, { params: {}, sourceUrl: null }));
    expect(html).toContain('isn’t stored on qedmarket');
    expect(html).not.toContain('<a');
  });
});
