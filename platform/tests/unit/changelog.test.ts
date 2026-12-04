import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { atomFeed, entryHtml, xml } from '@/lib/changelog-feed';
import { isCalendarDate, parseChangelog, parseRoadmap, splitSections, type ChangelogEntry } from '@/lib/changelog';
import { CHANGELOG, ROADMAP } from '@/lib/changelog-source';
import { REPOSITORY_URL } from '@/lib/links';

/** A file of the repository, as it is on disk (the page reads the same file through the build). */
const file = (name: string) => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');

describe('reading CHANGELOG.md (#221)', () => {
  it('F-221-P1: sections start at `## `; what comes before the first is dropped, and a `## ` in a code fence is code', () => {
    const text = ['# Title', 'intro', '', '## One', 'a', '', '```', '## not a heading', '```', '## Two', 'b', ''].join(
      '\n',
    );
    expect(splitSections(text)).toEqual([
      { heading: 'One', body: 'a\n\n```\n## not a heading\n```' },
      { heading: 'Two', body: 'b' },
    ]);
    // Deeper headings and a heading mark with no text are body text.
    expect(splitSections('## A\n### sub\n##\nx')).toEqual([{ heading: 'A', body: '### sub\n##\nx' }]);
    // A closing run of marks is not part of the heading, but a `#` in a word is.
    expect(splitSections('## C# ##\nx')).toEqual([{ heading: 'C#', body: 'x' }]);
  });

  it('F-221-P2: an entry is a real date, an optional title and a list; newest first whatever the file order', () => {
    const text = [
      '# Changelog',
      '## 2026-12-01',
      '- old',
      '## 2026-12-03 Filters and sorting',
      '- newer',
      '## 2026-12-02: a colon is fine',
      '- middle',
      '## 2026-11-30 - so is a dash',
      '- oldest',
    ].join('\r\n');
    expect(parseChangelog(text)).toEqual([
      { id: '2026-12-03', date: '2026-12-03', title: 'Filters and sorting', body: '- newer' },
      { id: '2026-12-02', date: '2026-12-02', title: 'a colon is fine', body: '- middle' },
      { id: '2026-12-01', date: '2026-12-01', title: null, body: '- old' },
      { id: '2026-11-30', date: '2026-11-30', title: 'so is a dash', body: '- oldest' },
    ]);
  });

  it('F-221-P3: a heading that is not a real date, and an entry with nothing in it, are left out', () => {
    const text = [
      '## 2026-02-30',
      '- no such day',
      '## Unreleased',
      '- not a date',
      '## 2026-12-04x',
      '- not a date either',
      '## 2026-12-04',
      '',
      '## 2026-12-03',
      '- fine',
    ].join('\n');
    expect(parseChangelog(text).map((e) => e.date)).toEqual(['2026-12-03']);
    expect(isCalendarDate('2026-12-04')).toBe(true);
    expect(isCalendarDate('2028-02-29')).toBe(true);
    for (const bad of ['2026-02-29', '2026-13-01', '2026-00-10', '2026-12-32', '26-12-04', '2026-1-4', '', 'today']) {
      expect(isCalendarDate(bad)).toBe(false);
    }
  });

  it('F-221-P4: two entries of one day: the first written is the newer, and the older keeps the plain date as its id', () => {
    const text = '## 2026-12-04 Evening\n- b\n## 2026-12-04 Morning\n- a\n## 2026-12-04\n- first';
    expect(parseChangelog(text).map((e) => [e.id, e.title])).toEqual([
      ['2026-12-04-3', 'Evening'],
      ['2026-12-04-2', 'Morning'],
      ['2026-12-04', null],
    ]);
    // Adding an entry on top later changes no id a feed reader has seen.
    const later = parseChangelog(`## 2026-12-04 Night\n- c\n${text}`);
    const before = new Map(parseChangelog(text).map((e) => [e.title, e.id]));
    for (const e of later.filter((x) => x.title !== 'Night')) expect(e.id).toBe(before.get(e.title));
    expect(later[0]).toMatchObject({ title: 'Night', id: '2026-12-04-4' });
  });

  const date = fc
    .integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2099, 11, 31) })
    .map((t) => new Date(t).toISOString().slice(0, 10));
  const line = fc
    .stringMatching(/^[A-Za-z0-9,.!?()`*_ -]{1,60}$/)
    .filter((l) => l.trim() !== '' && !/^\s*[-*#]/.test(l));

  it('F-221-P5: any list of entries, written out and read back, is newest first with a unique id each', () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ date, title: fc.option(line, { nil: null }), item: line }), { maxLength: 30 }),
        (written) => {
          const text = written
            .map((e) => `## ${e.date}${e.title ? ` ${e.title.trim()}` : ''}\n\n- ${e.item.trim()}\n`)
            .join('\n');
          const read = parseChangelog(text);
          expect(read).toHaveLength(written.length);
          for (let i = 1; i < read.length; i++) expect(read[i - 1].date >= read[i].date).toBe(true);
          expect(new Set(read.map((e) => e.id)).size).toBe(read.length);
          // The same entries, whatever the order they were written in.
          expect(read.map((e) => e.date).sort()).toEqual(written.map((e) => e.date).sort());
        },
      ),
    );
  });

  it('F-221-P6: the roadmap is its groups, in the order written, each with its list', () => {
    expect(parseRoadmap('# Roadmap\nintro\n## Now\n- a\n## Empty\n## Next\n- b\n- c')).toEqual([
      { title: 'Now', body: '- a' },
      { title: 'Next', body: '- b\n- c' },
    ]);
  });
});

describe('the changelog and the roadmap of the repository (#221)', () => {
  const changelog = file('CHANGELOG.md');

  it('F-221-F1: every `## ` section of CHANGELOG.md is an entry with a real date and something in it, newest first', () => {
    const headings = splitSections(changelog);
    expect(headings.length).toBeGreaterThan(0);
    // Nothing was left out by the reader, and the file is written in the order it is shown in.
    expect(parseChangelog(changelog)).toHaveLength(headings.length);
    expect(CHANGELOG).toHaveLength(headings.length);
    const written = headings.map((h) => h.heading.slice(0, 10));
    expect(written).toEqual([...written].sort().reverse());
    for (const e of CHANGELOG) {
      expect(isCalendarDate(e.date)).toBe(true);
      expect(e.body).toMatch(/^- \S/);
    }
  });

  it('F-221-F2: the entries say what people see: no issue or pull request numbers, no TeX dollar signs, no raw HTML', () => {
    for (const e of CHANGELOG) {
      expect(e.body).not.toMatch(/#\d+|\$|<\/?[a-z]/i);
      expect(e.title ?? '').not.toMatch(/#\d+/);
    }
  });

  it('F-221-F3: every group of the roadmap has links, and only to issues of this repository', () => {
    expect(ROADMAP.map((g) => g.title)).toEqual(['Building now', 'Next']);
    expect(parseRoadmap(file('ROADMAP.md'))).toEqual(ROADMAP);
    const issue = new RegExp(`\\]\\(${REPOSITORY_URL.replace(/[.]/g, '\\.')}/issues/[1-9]\\d*\\)`);
    for (const g of ROADMAP) {
      const items = g.body.split('\n').filter((l) => l.startsWith('- '));
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) expect(item).toMatch(issue);
    }
  });
});

describe('the Atom feed (#221)', () => {
  /** XML 1.0 well-formedness as far as this feed needs it: one root, balanced tags, quoted attributes, no stray `&` or `<`, only legal characters. */
  function problem(doc: string): string | null {
    if (/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(doc)) return 'a character XML cannot hold';
    const declaration = '<?xml version="1.0" encoding="utf-8"?>';
    if (!doc.startsWith(declaration)) return 'no declaration';
    const body = doc.slice(declaration.length);
    const tag =
      /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_][\w.:-]*="(?:[^"<&]|&(?:amp|lt|gt|quot|apos);)*")*)\s*(\/?)>/y;
    const text = /^(?:[^<>&]|&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)*$/;
    const open: string[] = [];
    let roots = 0;
    let i = 0;
    while (i < body.length) {
      if (body[i] === '<') {
        tag.lastIndex = i;
        const m = tag.exec(body);
        if (!m) return `a tag that is not well formed at ${i}: ${body.slice(i, i + 40)}`;
        if (m[1]) {
          if (open.pop() !== m[2]) return `</${m[2]}> closes nothing`;
        } else {
          if (open.length === 0) roots++;
          if (!m[4]) open.push(m[2]);
        }
        i = tag.lastIndex;
      } else {
        const end = body.indexOf('<', i);
        const chunk = body.slice(i, end < 0 ? body.length : end);
        if (!text.test(chunk)) return `text with a bare & or >: ${chunk.slice(0, 40)}`;
        if (open.length === 0 && chunk.trim()) return 'text outside the root';
        i += chunk.length;
      }
    }
    return open.length === 0 && roots === 1 ? null : 'not one root, or a tag left open';
  }

  const ORIGIN = 'https://qedmarket.example';
  const entries: ChangelogEntry[] = parseChangelog(
    '## 2026-12-04 Votes & more <b>\n\n- Comments can be **voted** on, see [the issue](https://github.com/theproofnetwork/platform/issues/1).\n- A `code` & "quote".\n\n## 2026-12-03\n\n- Older.\n',
  );

  it('F-221-A1: the feed has the entries newest first, each with its date, its anchor as id and its list as HTML', () => {
    const feed = atomFeed(entries, `${ORIGIN}/`);
    expect(problem(feed)).toBeNull();
    expect(feed).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
    expect(feed).toContain(`<id>${ORIGIN}/changelog</id>`);
    expect(feed).toContain(`<link rel="self" type="application/atom+xml" href="${ORIGIN}/changelog/feed.xml"/>`);
    expect(feed).toContain('<updated>2026-12-04T00:00:00Z</updated>');
    expect(feed.match(/<entry>/g)).toHaveLength(2);
    expect(feed.indexOf('2026-12-04T00:00:00Z</updated>\n  <author')).toBeGreaterThan(0);
    expect(feed.indexOf(`<id>${ORIGIN}/changelog#2026-12-04</id>`)).toBeLessThan(
      feed.indexOf(`<id>${ORIGIN}/changelog#2026-12-03</id>`),
    );
    // The title is escaped, and the list is HTML inside the content, escaped again.
    expect(feed).toContain('<title>4 Dec 2026: Votes &amp; more &lt;b&gt;</title>');
    expect(feed).toContain('<title>3 Dec 2026</title>');
    expect(feed).toContain(
      '&lt;ul&gt;&lt;li&gt;Comments can be &lt;strong&gt;voted&lt;/strong&gt; on, see &lt;a href=&quot;https://github.com/theproofnetwork/platform/issues/1&quot;&gt;the issue&lt;/a&gt;.&lt;/li&gt;',
    );
  });

  it('F-221-A2: no entries is still a feed', () => {
    const feed = atomFeed([], ORIGIN);
    expect(problem(feed)).toBeNull();
    expect(feed).not.toContain('<entry>');
    expect(feed).toContain('<updated>1970-01-01T00:00:00Z</updated>');
  });

  it('F-221-A3: the feed of the repository’s own changelog is well formed, one entry for each', () => {
    const feed = atomFeed(CHANGELOG, ORIGIN);
    expect(problem(feed)).toBeNull();
    expect(feed.match(/<entry>/g)).toHaveLength(CHANGELOG.length);
    expect(feed).toContain(`<updated>${CHANGELOG[0].date}T00:00:00Z</updated>`);
  });

  it('F-221-A4: text is escaped for XML: the five characters of markup, and characters XML cannot hold are dropped', () => {
    expect(xml(`<a href="x">&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;');
    expect(xml('a\u0000b\u001fc\ud800d\ufffee\uffff')).toBe('abcde');
    expect(xml('tab\tnew\nline\rok 😀')).toBe('tab\tnew\nline\rok 😀');
  });

  const unit = fc.oneof(
    fc.string({ unit: 'binary', minLength: 1, maxLength: 1 }),
    fc.constantFrom(
      '\ud800',
      '\udfff',
      '\ufffe',
      '\uffff',
      '\u0000',
      '\u001f',
      '&',
      '<',
      '>',
      '"',
      "'",
      ']]>',
      '&amp;',
      '\n',
      '- ',
    ),
  );
  const anyText = fc.string({ unit, maxLength: 80 });
  const day = fc
    .integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2099, 11, 31) })
    .map((t) => new Date(t).toISOString().slice(0, 10));
  const anyEntries = fc.array(
    fc.record({ id: anyText, date: day, title: fc.option(anyText, { nil: null }), body: anyText }),
    { maxLength: 12 },
  );

  it('F-221-A5: any text in any entry gives a well-formed feed, newest first, and no markup of its own in it', () => {
    fc.assert(
      fc.property(anyEntries, (list) => {
        const feed = atomFeed(list, ORIGIN);
        expect(problem(feed)).toBeNull();
        expect(feed.match(/<entry>/g)?.length ?? 0).toBe(list.length);
        // The dates of the entries follow each other newest first, and the feed's is the newest.
        const dates = [...feed.matchAll(/<updated>([^<]*)<\/updated>/g)].map((m) => m[1]);
        for (let i = 2; i < dates.length; i++) expect(dates[i - 1] >= dates[i]).toBe(true);
        if (dates.length > 1) expect(dates[0]).toBe(dates[1]);
        // Only the tags the feed writes itself are in it.
        const tags = new Set([...feed.matchAll(/<\/?([A-Za-z][\w:.-]*)/g)].map((m) => m[1]));
        for (const t of tags)
          expect([
            'feed',
            'title',
            'subtitle',
            'id',
            'link',
            'updated',
            'author',
            'name',
            'entry',
            'content',
          ]).toContain(t);
      }),
    );
  });

  it('F-221-A6: an entry whose date does not exist is left out, not written with a made-up one', () => {
    const feed = atomFeed(
      [
        { id: 'x', date: '2026-02-30', title: null, body: '- a' },
        { id: 'y', date: 'soon', title: null, body: '- b' },
        { id: '2026-12-01', date: '2026-12-01', title: null, body: '- c' },
      ],
      ORIGIN,
    );
    expect(problem(feed)).toBeNull();
    expect(feed.match(/<entry>/g)).toHaveLength(1);
  });

  it('F-221-A7: an entry’s list as HTML: items, marks, absolute links only, and nothing the text says is markup', () => {
    expect(entryHtml('- one\n- **two** and `three`\n\n1. a\n2. b')).toBe(
      '<ul><li>one</li><li><strong>two</strong> and <code>three</code></li></ul>\n<ol><li>a</li><li>b</li></ol>',
    );
    // A link that is not absolute http(s) or mailto keeps its text and loses the address.
    expect(entryHtml('[a](javascript:alert(1)) [b](/stats) [c](https://x.org/?a=1&b=2)')).toBe(
      '<p>a b <a href="https://x.org/?a=1&amp;b=2">c</a></p>',
    );
    // HTML in the text is text.
    expect(entryHtml('- <script>alert(1)</script> & <b>x</b>')).toBe(
      '<ul><li>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;x&lt;/b&gt;</li></ul>',
    );
  });

  it('F-221-A8: GET /changelog/feed.xml is Atom for the site’s own address, cached in public', async () => {
    const { GET } = await import('@/app/changelog/feed.xml/route');
    const res = GET(new Request('http://other.example/changelog/feed.xml'));
    expect(res.headers.get('content-type')).toBe('application/atom+xml; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(res.headers.get('set-cookie')).toBeNull();
    const body = await res.text();
    expect(problem(body)).toBeNull();
    // The configured address (`BETTER_AUTH_URL`, set by the test setup), not the request's.
    expect(body).toContain('<id>http://test.local/changelog</id>');
    expect(body).not.toContain('other.example');
  });
});
