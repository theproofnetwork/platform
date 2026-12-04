import type { Nodes } from 'mdast';
import { toString } from 'mdast-util-to-string';
import { isCalendarDate, type ChangelogEntry } from './changelog';
import { day } from './format';
import { safeUrl } from './markdown';
import { parseStorable } from './markdown-tree';
import { changelogFeedPath, changelogPath } from './nav';

/**
 * The changelog as an Atom feed (#221, RFC 4287), for `GET /changelog/feed.xml`. Pure: the page's entries in, the
 * document out, so a test can feed it anything.
 *
 * Everything that is not fixed text goes through {@link xml}, and an entry's list is turned into HTML here and
 * escaped once more, as `<content type="html">` asks.
 */

/** What XML 1.0 may not contain: control characters (but tab, newline and return), lone surrogates, U+FFFE and U+FFFF. */
const NOT_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const ESCAPED: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

/** `text` as XML text or an attribute value: characters XML cannot hold are dropped, the five that mean markup escaped. */
export function xml(text: string): string {
  return text.replace(NOT_XML, '').replace(/[&<>"']/g, (c) => ESCAPED[c]);
}

/** The HTML of an entry's Markdown: lists, paragraphs and the usual inline marks; any other node as its text. */
export function entryHtml(markdown: string): string {
  const tree = parseStorable(markdown);
  // Nested too deeply to read (nobody writes it): the text as it is.
  if (!tree) return `<p>${xml(markdown)}</p>`;
  return render(tree);
}

function kids(node: { children: Nodes[] }): string {
  return node.children.map(render).join('');
}

function render(node: Nodes): string {
  switch (node.type) {
    case 'root':
      return node.children.map(render).join('\n');
    case 'paragraph':
      return `<p>${kids(node)}</p>`;
    case 'heading':
      return `<p><strong>${kids(node)}</strong></p>`;
    case 'text':
      return xml(node.value);
    case 'strong':
      return `<strong>${kids(node)}</strong>`;
    case 'emphasis':
      return `<em>${kids(node)}</em>`;
    case 'delete':
      return `<del>${kids(node)}</del>`;
    case 'inlineCode':
      return `<code>${xml(node.value)}</code>`;
    case 'break':
      return '<br />';
    case 'thematicBreak':
      return '<hr />';
    case 'blockquote':
      return `<blockquote>${kids(node)}</blockquote>`;
    case 'code':
      return `<pre><code>${xml(node.value)}</code></pre>`;
    case 'link': {
      // Only an absolute http(s) or mailto address becomes a link, as on the page (`safeUrl`, `Markdown`).
      const href = safeUrl(node.url);
      return /^(https?:\/\/|mailto:)/i.test(href) ? `<a href="${xml(href)}">${kids(node)}</a>` : kids(node);
    }
    case 'list': {
      const tag = node.ordered ? 'ol' : 'ul';
      return `<${tag}>${node.children.map(render).join('')}</${tag}>`;
    }
    case 'listItem': {
      // A tight list's items are their text, not paragraphs.
      const inner = node.children.map((c) => (c.type === 'paragraph' && !node.spread ? kids(c) : render(c)));
      return `<li>${inner.join('')}</li>`;
    }
    default:
      return xml(toString(node));
  }
}

const NEVER = '1970-01-01T00:00:00Z';

/** What the feed reads of an entry: `parseChangelog`'s entries, and anything else with these fields. */
export type FeedEntry = Pick<ChangelogEntry, 'id' | 'date' | 'title' | 'body'>;

/**
 * The feed of `entries`, newest first whatever order they come in, for the site at `origin` (no trailing slash).
 * An entry has its date as `updated` (a changelog says a day, not a minute) and its anchor on the page as its id,
 * so the id is the same whenever the feed is read. An entry whose date does not exist is left out. A note by the team
 * is a quote that starts with its label, "From the team:", in the entry as it is written, so it keeps its label here.
 */
export function atomFeed(entries: readonly FeedEntry[], origin: string): string {
  const site = origin.replace(/\/+$/, '');
  const page = `${site}${changelogPath}`;
  const kept = entries
    .filter((e) => isCalendarDate(e.date))
    .map((e, order) => ({ e, order }))
    .sort((a, b) => (a.e.date === b.e.date ? a.order - b.order : a.e.date < b.e.date ? 1 : -1))
    .map(({ e }) => e);
  const updated = kept[0] ? `${kept[0].date}T00:00:00Z` : NEVER;
  const items = kept.map((e) => {
    // Without the characters XML cannot hold first: `encodeURIComponent` throws on a lone surrogate.
    const link = `${page}#${encodeURIComponent(e.id.replace(NOT_XML, ''))}`;
    return [
      '  <entry>',
      `    <title>${xml(e.title ? `${day(e.date)}: ${e.title}` : day(e.date))}</title>`,
      `    <id>${xml(link)}</id>`,
      `    <link rel="alternate" type="text/html" href="${xml(link)}"/>`,
      `    <updated>${e.date}T00:00:00Z</updated>`,
      `    <content type="html">${xml(entryHtml(e.body))}</content>`,
      '  </entry>',
    ].join('\n');
  });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    '  <title>qedmarket changelog</title>',
    '  <subtitle>What changed on qedmarket, newest first.</subtitle>',
    `  <id>${xml(page)}</id>`,
    `  <link rel="self" type="application/atom+xml" href="${xml(`${site}${changelogFeedPath}`)}"/>`,
    `  <link rel="alternate" type="text/html" href="${xml(page)}"/>`,
    `  <updated>${updated}</updated>`,
    '  <author><name>qedmarket</name></author>',
    ...items,
    '</feed>',
    '',
  ].join('\n');
}
