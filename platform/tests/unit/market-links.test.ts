import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { linkedPages, MAX_LINKS_PER_TEXT } from '@/lib/market-links';
import { handleOfSegment, MARKET_SLUG, pageOfPath, UUID } from '@/lib/paths';

const ORIGIN = 'https://qedmarket.com';
const slugs = (text: string) => linkedPages(text, ORIGIN).markets;
const COMMENT = '0b6f8a9e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const TRADE = '1c7a9b0f-2d3e-4f50-9a1b-2c3d4e5f6a7b';

describe('I18-AC5: which links in a text count', () => {
  it('counts absolute URLs on the origin, bare or in a Markdown link', () => {
    expect(slugs('Reduces to https://qedmarket.com/markets/twin-primes-2030.')).toEqual(['twin-primes-2030']);
    expect(slugs('[L1](https://qedmarket.com/markets/l1 "lemma 1") and <https://qedmarket.com/markets/l2>')).toEqual([
      'l1',
      'l2',
    ]);
  });

  it('counts a URL in Markdown emphasis, and a market named by its id', () => {
    expect(
      slugs(
        '**https://qedmarket.com/markets/a** _https://qedmarket.com/markets/b_ ~~https://qedmarket.com/markets/c~~',
      ),
    ).toEqual(['a', 'b', 'c']);
    const id = '0b6f8a9e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
    expect(slugs(`https://qedmarket.com/markets/${id}`)).toEqual([id]);
    expect(slugs('xhttps://qedmarket.com/markets/a')).toEqual([]);
  });

  it('counts the trades page, an anchor or a query as the market', () => {
    expect(
      slugs(
        'https://qedmarket.com/markets/a/trades https://qedmarket.com/markets/b#comments [c](https://qedmarket.com/markets/c?sort=new) https://qedmarket.com/markets/d/',
      ),
    ).toEqual(['a', 'b', 'c', 'd']);
  });

  it('ignores other sites, other paths and relative links, which comments don’t render as links', () => {
    expect(slugs('https://example.com/markets/a https://qedmarket.com.evil.io/markets/b')).toEqual([]);
    expect(slugs('https://qedmarket.com@example.com/markets/a [x](//qedmarket.com/markets/b)')).toEqual([]);
    expect(slugs('[x](/markets/a)')).toEqual([]);
    expect(
      slugs('https://qedmarket.com/markets https://qedmarket.com/markets/a/b https://qedmarket.com/marketsx/c'),
    ).toEqual([]);
    expect(slugs('see /markets/a, or https://qedmarket.com/markets/Upper')).toEqual([]);
  });

  it('ignores links in code spans and fenced code blocks', () => {
    const text = [
      'An example: `https://qedmarket.com/markets/span` and ``[x](https://qedmarket.com/markets/double)``',
      '```',
      'https://qedmarket.com/markets/fenced',
      '```',
      '~~~~lean',
      '-- https://qedmarket.com/markets/tilde',
      '~~~~',
      'But https://qedmarket.com/markets/prose counts.',
    ].join('\n');
    expect(slugs(text)).toEqual(['prose']);
  });

  it('keeps the order of first appearance, each slug once, at most 20', () => {
    expect(
      slugs(
        '[b](https://qedmarket.com/markets/b) https://qedmarket.com/markets/a https://qedmarket.com/markets/b/trades',
      ),
    ).toEqual(['b', 'a']);
    const many = Array.from({ length: 30 }, (_, i) => `https://qedmarket.com/markets/m${i}`).join(' ');
    expect(slugs(many)).toEqual(Array.from({ length: MAX_LINKS_PER_TEXT }, (_, i) => `m${i}`));
  });

  it('counts a problem’s, a comment’s or a trade’s page, which links the problem it is on, within the same 20', () => {
    expect(
      linkedPages(
        `See https://qedmarket.com/comments/${COMMENT}#reply, https://qedmarket.com/markets/a, https://qedmarket.com/problems/p?market=a and https://qedmarket.com/trades/${TRADE}`,
        ORIGIN,
      ),
    ).toEqual({ problems: ['p'], markets: ['a'], comments: [COMMENT], trades: [TRADE] });
    expect(linkedPages('https://qedmarket.com/comments/not-an-id', ORIGIN).comments).toEqual([]);
    const many = Array.from({ length: 19 }, (_, i) => `https://qedmarket.com/markets/m${i}`);
    const found = linkedPages(
      [...many, `https://qedmarket.com/comments/${COMMENT}`, 'https://qedmarket.com/markets/late'].join(' '),
      ORIGIN,
    );
    expect(found.markets).toHaveLength(19);
    expect(found.comments).toEqual([COMMENT]);
  });

  it('takes a link’s target, never its text or an image’s alt text', () => {
    expect(slugs('[https://qedmarket.com/markets/collatz](https://evil.example/phish)')).toEqual([]);
    expect(slugs('![https://qedmarket.com/markets/a](https://media.giphy.com/media/x/giphy.gif)')).toEqual([]);
    expect(slugs('[look here](https://qedmarket.com/markets/target)')).toEqual(['target']);
  });

  it('counts an image the page shows as a link, and links by reference', () => {
    expect(slugs('![a diagram](https://qedmarket.com/markets/drawn)')).toEqual(['drawn']);
    expect(slugs('See [the lemma][l] and ![it][l].\n\n[l]: https://qedmarket.com/markets/lemma')).toEqual(['lemma']);
    expect(slugs('[unused]: https://qedmarket.com/markets/unused')).toEqual([]);
  });

  it('ignores indented code and math, which are written out, not followed', () => {
    expect(
      slugs('Example:\n\n    https://qedmarket.com/markets/indented\n\nand $https://qedmarket.com/markets/math$'),
    ).toEqual([]);
  });

  it('needs the site’s scheme, host and port; ids count in either case', () => {
    expect(
      slugs('http://qedmarket.com/markets/a https://qedmarket.com:8443/markets/b https://QEDMARKET.com/markets/c'),
    ).toEqual(['c']);
    const upper = linkedPages(
      `https://qedmarket.com/comments/${COMMENT.toUpperCase()} https://qedmarket.com/markets/${TRADE.toUpperCase()}`,
      ORIGIN,
    );
    expect(upper).toEqual({ problems: [], markets: [TRADE], comments: [COMMENT], trades: [] });
  });

  it('takes time linear in the text, even with a long run of punctuation after a URL', () => {
    // A description's worth (20,000 characters). GFM's tokenizer took seconds on this, and the
    // regex before it about one; parsing it now takes a few milliseconds.
    const text = `https://qedmarket.com/markets/a${'.,;:!?'.repeat(3_400)}x`;
    const started = performance.now();
    expect(slugs(text)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(300);
  });

  it('counts nothing without an origin', () => {
    expect(linkedPages('https://qedmarket.com/markets/a', null)).toEqual({
      problems: [],
      markets: [],
      comments: [],
      trades: [],
    });
  });

  it('never throws, and returns at most 20 well-formed slugs for any text', () => {
    const piece = fc.constantFrom(
      'https://qedmarket.com/markets/',
      '](https://qedmarket.com/markets/',
      `https://qedmarket.com/comments/${COMMENT}`,
      '`',
      '```\n',
      '\n',
      ' ',
      ')',
      'a-1',
      'Z',
      '#x',
      '/trades',
    );
    fc.assert(
      fc.property(fc.array(fc.oneof(piece, fc.string({ maxLength: 8 })), { maxLength: 60 }), (parts) => {
        const { markets, comments, trades } = linkedPages(parts.join(''), ORIGIN);
        expect(markets.length + comments.length + trades.length).toBeLessThanOrEqual(MAX_LINKS_PER_TEXT);
        expect(new Set(markets).size).toBe(markets.length);
        for (const slug of markets) expect(slug).toMatch(MARKET_SLUG);
        for (const id of comments) expect(id).toMatch(UUID);
      }),
    );
  });
});

describe('handleOfSegment', () => {
  it('reads a handle from a user page’s path segment, encoded or not, and nothing else', () => {
    expect(handleOfSegment('emmy')).toBe('emmy');
    expect(handleOfSegment('%65mmy')).toBe('emmy');
    expect(handleOfSegment('trader-0f3a')).toBe('trader-0f3a');
    for (const bad of ['%00', 'a%00b', '%', '%25', 'Emmy', 'market:collatz-2030', '', 'a'.repeat(101)]) {
      expect(handleOfSegment(bad), bad).toBeNull();
    }
  });
});

describe('pageOfPath', () => {
  it('reads a market’s page or trades page, or a comment’s page, nothing else', () => {
    expect(pageOfPath('/problems/collatz')).toEqual({ kind: 'problem', ref: 'collatz' });
    expect(pageOfPath('/problems/collatz/')).toEqual({ kind: 'problem', ref: 'collatz' });
    expect(pageOfPath(`/problems/${COMMENT.toUpperCase()}`)).toEqual({ kind: 'problem', ref: COMMENT });
    expect(pageOfPath('/problems/collatz/trades')).toBeNull();
    expect(pageOfPath('/markets/collatz-2030')).toEqual({ kind: 'market', ref: 'collatz-2030' });
    expect(pageOfPath('/markets/collatz-2030/trades/')).toEqual({ kind: 'market', ref: 'collatz-2030' });
    expect(pageOfPath(`/comments/${COMMENT}`)).toEqual({ kind: 'comment', id: COMMENT });
    expect(pageOfPath(`/trades/${COMMENT}/`)).toEqual({ kind: 'trade', id: COMMENT });
    expect(pageOfPath(`/comments/${COMMENT.toUpperCase()}`)).toEqual({ kind: 'comment', id: COMMENT });
    expect(pageOfPath(`/markets/${COMMENT.toUpperCase()}`)).toEqual({ kind: 'market', ref: COMMENT });
    expect(pageOfPath('/markets/collatz-2030/submissions')).toBeNull();
    expect(pageOfPath('/markets/%61')).toBeNull();
    expect(pageOfPath(`/markets/${'a'.repeat(61)}`)).toBeNull();
    expect(pageOfPath(`/comments/${COMMENT}/replies`)).toBeNull();
    expect(pageOfPath('/users/alice')).toBeNull();
  });
});
