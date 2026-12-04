import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChangelogEntryView, TEAM_NOTE_LABEL, TEAM_TAG_LABEL } from '@/components/ChangelogEntryView';
import { atomFeed, entryHtml, xml } from '@/lib/changelog-feed';
import {
  isCalendarDate,
  parseChangelog,
  parseRoadmap,
  splitSections,
  splitTeamNotes,
  TEAM_MARK,
  type ChangelogEntry,
} from '@/lib/changelog';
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
    const draft = (date: string, title: string | null, body: string) => ({
      id: date,
      date,
      title,
      body,
      human: false,
      parts: [{ human: false, markdown: body }],
    });
    expect(parseChangelog(text)).toEqual([
      draft('2026-12-03', 'Filters and sorting', '- newer'),
      draft('2026-12-02', 'a colon is fine', '- middle'),
      draft('2026-12-01', null, '- old'),
      draft('2026-11-30', 'so is a dash', '- oldest'),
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

  it('F-221-P7: a quote that starts with the mark is a note by the team; the mark is taken off and the rest is kept in order', () => {
    expect(TEAM_MARK).toBe('**From the team:**');
    const body = [
      '- a draft',
      '',
      '> **From the team:** one line',
      '',
      '- another draft',
      '> **From the team:** two',
      '> lines, with *marks*',
      '>',
      '> and a second paragraph',
      'text straight after the quote ends it',
    ].join('\n');
    expect(splitTeamNotes(body)).toEqual([
      { human: false, markdown: '- a draft' },
      { human: true, markdown: 'one line' },
      { human: false, markdown: '- another draft' },
      { human: true, markdown: 'two\nlines, with *marks*\n\nand a second paragraph' },
      { human: false, markdown: 'text straight after the quote ends it' },
    ]);
    // A mark on a line of its own, with the note on the next quoted lines.
    expect(splitTeamNotes('> **From the team:**\n> The words.\n\n- x')).toEqual([
      { human: true, markdown: 'The words.' },
      { human: false, markdown: '- x' },
    ]);
    // Two marks in a row are two notes.
    expect(splitTeamNotes('> **From the team:** a\n> **From the team:** b').map((p) => p.markdown)).toEqual(['a', 'b']);
    const [entry] = parseChangelog(`## 2026-12-04\n${body}`);
    expect(entry.human).toBe(true);
    expect(entry.parts).toHaveLength(5);
    // The entry keeps its text as written, for the feed and for GitHub.
    expect(entry.body).toBe(body);
  });

  it('F-221-P8: it is not a note in a code block, indented as code, a plain quote, a different mark, or inside a list', () => {
    for (const text of [
      '```\n> **From the team:** in code\n```',
      '~~~md\n> **From the team:** in code\n~~~',
      '    > **From the team:** indented as code',
      '> a plain quote',
      '> From the team: not bold',
      '> **From us:** another mark',
      '**From the team:** not a quote',
      '- > **From the team:** in a list item',
      '> **From the team:**',
    ]) {
      expect(splitTeamNotes(text).every((p) => !p.human)).toBe(true);
      const [entry] = parseChangelog(`## 2026-12-04\n${text}`);
      expect(entry.human).toBe(false);
      // Even a mark with nothing after it is shown, as written, rather than the entry coming out empty.
      expect(entry.parts.map((p) => p.markdown).join('\n')).toContain(text.trim().split('\n')[0].trim());
    }
    // A code block ends where its fence does: a note after it is a note.
    expect(
      splitTeamNotes('```\n> **From the team:** code\n```\n> **From the team:** real').map((p) => p.human),
    ).toEqual([false, true]);
  });

  it('F-221-P9: the roadmap has no notes: a marked quote there is text like any other', () => {
    expect(parseRoadmap('## Now\n> **From the team:** said by hand\n- a')).toEqual([
      { title: 'Now', body: '> **From the team:** said by hand\n- a' },
    ]);
  });

  /** Lines that include the marks, the fences, quotes and blanks: whatever order, the parts must hold together. */
  const noteLine = fc.constantFrom(
    '- a draft',
    'text',
    '> **From the team:** a note',
    '> **From the team:**',
    '> and on',
    '>',
    '',
    '```',
    '~~~',
    '    > **From the team:** indented',
    '> plain quote',
  );

  it('F-221-P10: any lines: no part is empty, the entry is human exactly when a part is, no mark is left at the start of a note', () => {
    fc.assert(
      fc.property(fc.array(noteLine, { maxLength: 25 }), (written) => {
        const parts = splitTeamNotes(written.join('\n'));
        for (const p of parts) {
          expect(p.markdown.trim()).not.toBe('');
          if (p.human) expect(p.markdown.startsWith(TEAM_MARK)).toBe(false);
        }
        const [entry] = parseChangelog(`## 2026-12-04\n- x\n${written.join('\n')}`);
        expect(entry.human).toBe(entry.parts.some((p) => p.human));
        expect(entry.parts.length).toBeGreaterThan(0);
        // Without a mark outside a code block nothing is a note, and the entry is one part, as written.
        if (!written.some((l) => l.includes('From the team:'))) {
          expect(entry.parts).toEqual([{ human: false, markdown: entry.body }]);
        }
      }),
    );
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
      // A list, which may have a note by the team above it.
      expect(e.body).toMatch(/^- \S/m);
    }
  });

  it('F-221-F4: the file says how a line by hand is marked, and the roadmap has no mark', () => {
    expect(changelog).toContain('`> **From the team:**`');
    expect(file('ROADMAP.md')).not.toContain('From the team');
    // Every note in the file has words in it, and an entry with one is tagged.
    for (const e of CHANGELOG) {
      expect(e.human).toBe(e.parts.some((p) => p.human));
      for (const p of e.parts) expect(p.markdown.trim()).not.toBe('');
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
      '\n> **From the team:** ',
      '\n> ',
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

  it('F-221-A9: a note by the team keeps its label in the feed, as a quote in the entry’s HTML, and the feed stays well formed', () => {
    const [entry] = parseChangelog('## 2026-12-04 Notes\n\n> **From the team:** Thanks & <welcome>.\n\n- a draft');
    const feed = atomFeed([entry], ORIGIN);
    expect(problem(feed)).toBeNull();
    expect(entryHtml(entry.body)).toBe(
      '<blockquote><p><strong>From the team:</strong> Thanks &amp; &lt;welcome&gt;.</p></blockquote>\n<ul><li>a draft</li></ul>',
    );
    expect(feed).toContain('&lt;blockquote&gt;&lt;p&gt;&lt;strong&gt;From the team:&lt;/strong&gt; Thanks');
    // An entry with no note has no such label.
    const [draft] = parseChangelog('## 2026-12-03\n- a draft');
    expect(atomFeed([draft], ORIGIN)).not.toContain('From the team');
  });
});

describe('an entry on the page (#221)', () => {
  const [byHand] = parseChangelog(
    '## 2026-12-04 With a note\n\n> **From the team:** Thanks, a **lot**.\n\n- a draft\n- another draft',
  );
  const [draftOnly] = parseChangelog('## 2026-12-03 Drafts\n\n- a draft\n- another draft');
  const html = (entry: ChangelogEntry) => renderToStaticMarkup(createElement(ChangelogEntryView, { entry }));

  it('F-221-R1: a note by the team is in a box with its label and the mark is gone; the drafts are not boxed', () => {
    const page = html(byHand);
    expect(page).toContain('<aside');
    expect(page).toContain(`aria-label="${TEAM_NOTE_LABEL}"`);
    expect(page).toContain(`${TEAM_NOTE_LABEL}</p>`);
    // The note's words, in Markdown, inside the box; the mark and the quote are not shown.
    expect(page).toMatch(/<aside[^>]*>.*Thanks, a <strong>lot<\/strong>\..*<\/aside>/s);
    expect(page).not.toContain('From the team');
    expect(page).not.toContain('<blockquote');
    // The drafts follow it, outside the box.
    const box = page.slice(page.indexOf('<aside'), page.indexOf('</aside>'));
    expect(box).not.toContain('a draft');
    expect(page.slice(page.indexOf('</aside>'))).toContain('<li>a draft</li>');
    expect(html(draftOnly)).not.toContain('<aside');
  });

  it('F-221-R2: an entry with a note is tagged beside its date, an entry of drafts only is not', () => {
    const page = html(byHand);
    expect(page).toContain(TEAM_TAG_LABEL);
    expect(page.indexOf('<time')).toBeLessThan(page.indexOf(TEAM_TAG_LABEL));
    expect(page.indexOf(TEAM_TAG_LABEL)).toBeLessThan(page.indexOf('With a note'));
    // The tag and the date are in the heading.
    expect(page).toMatch(/<h2[^>]*>.*<time.*By the team.*With a note.*<\/h2>/s);
    expect(html(draftOnly)).not.toContain(TEAM_TAG_LABEL);
    expect(html(draftOnly)).not.toContain(TEAM_NOTE_LABEL);
  });

  it('F-221-R3: the markup has no fixed width, so it fits a phone: the box and its text wrap, nothing is wider than the page', () => {
    for (const page of [html(byHand), html(draftOnly)]) {
      expect(page).not.toMatch(/(?:^|[\s"])(?:min-|max-)?w-(?:\[\d|\d)/);
      expect(page).not.toMatch(/style="[^"]*(?:width|margin)/);
      expect(page).not.toMatch(/\b(?:whitespace-pre|overflow-x-visible|absolute|fixed)\b/);
    }
    // Wrapping header: the date, the tag and the title can drop to a new line.
    expect(html(byHand)).toMatch(/<h2 class="[^"]*\bflex-wrap\b/);
    // The label does not carry the meaning by colour alone: it is words, and the stripe is a second hint.
    expect(html(byHand)).toContain('border-l-accent');
  });

  it('F-221-R4: a note and the drafts around it keep their order, and any text in a note is escaped', () => {
    const [mixed] = parseChangelog(
      '## 2026-12-04\n- first\n\n> **From the team:** <script>alert(1)</script>\n\n- last',
    );
    const page = html(mixed);
    expect(page.indexOf('<li>first</li>')).toBeLessThan(page.indexOf('<aside'));
    expect(page.indexOf('</aside>')).toBeLessThan(page.indexOf('<li>last</li>'));
    expect(page).not.toContain('<script>');
  });
});
