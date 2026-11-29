import type { Nodes, Root } from 'mdast';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { toString } from 'mdast-util-to-string';
import { gfmFootnote } from 'micromark-extension-gfm-footnote';
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified, type Processor } from 'unified';
import { gifUrl, safeUrl } from './markdown';
import { splitProblemRefs } from './problem-numbers';

/**
 * GFM as `remark-gfm` adds it, except that bare URLs (`https://…`, `www.…`)
 * become links in `mdast-util-gfm`'s pass over the finished tree, not in
 * micromark's tokenizer: the tokenizer takes time quadratic in a run of
 * punctuation after a URL (seconds for a long description), the pass takes
 * linear time. Unlike the tokenizer, the pass links only hosts with a dot (so not
 * `http://localhost`), as GFM's spec says, and keeps a trailing `*`, `_` or `~`
 * that isn't emphasis.
 */
function remarkGfmLinear(this: Processor) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(gfmFootnote(), gfmStrikethrough(), gfmTable(), gfmTaskListItem());
  (data.fromMarkdownExtensions ??= []).push(gfmFromMarkdown());
}

/**
 * The Markdown that comments and descriptions are written in: GFM with TeX math.
 * `components/Markdown.tsx` renders with these plugins and {@link parseMarkdown}
 * reads with them, so a link, code or math is the same thing to both. Pure and
 * client-safe.
 */
export const MARKDOWN_SYNTAX = [remarkGfmLinear, remarkMath];

const parser = unified().use(remarkParse).use(MARKDOWN_SYNTAX).freeze();

export function parseMarkdown(markdown: string): Root {
  return parser.parse(markdown);
}

/**
 * Deeper than this (a quote in a list in a quote…), a text is refused when it is
 * written: no one writes it, and parsing and rendering recurse once per level,
 * thousands of levels exhaust the stack.
 */
export const MAX_MARKDOWN_DEPTH = 32;

/** How deeply `tree`'s nodes nest: 1 for an empty text. */
function depthOf(tree: Root): number {
  let deepest = 0;
  const stack: [Nodes, number][] = [[tree, 1]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    deepest = Math.max(deepest, depth);
    if ('children' in node) for (const child of node.children) stack.push([child, depth + 1]);
  }
  return deepest;
}

/**
 * `markdown`'s tree, or null if it nests deeper than {@link MAX_MARKDOWN_DEPTH}:
 * a comment or a description that is refused when it is written.
 */
export function parseStorable(markdown: string): Root | null {
  let tree: Root;
  try {
    tree = parseMarkdown(markdown);
  } catch {
    // Only nesting thousands of levels deep makes the parser fail (its recursion).
    return null;
  }
  return depthOf(tree) > MAX_MARKDOWN_DEPTH ? null : tree;
}

/** Every node of `tree`, in document order; iterative, so deep nesting can't overflow the stack. */
function* nodesOf(tree: Root): Generator<Nodes> {
  const stack: Nodes[] = [tree];
  while (stack.length > 0) {
    const node = stack.pop()!;
    yield node;
    if ('children' in node) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
}

/**
 * The URLs a reader of `markdown` can follow, in order: the targets of its links
 * (`[text](url)`, `<url>`, a bare URL, or by reference), and of its images that
 * `Markdown.tsx` shows as a link to the image (all but an allowed GIF). Only URLs
 * `safeUrl` keeps. Never a link's text or an image's alt text, and nothing in code
 * or math: those are written out, not followed.
 */
export function linkTargets(markdown: string | Root): string[] {
  let tree: Root;
  try {
    tree = typeof markdown === 'string' ? parseMarkdown(markdown) : markdown;
  } catch {
    return []; // Nested thousands of levels deep, from before such texts were refused: nothing to follow.
  }
  const definitions = new Map<string, string>();
  for (const node of nodesOf(tree)) {
    // As in CommonMark, the first definition of a label wins.
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
  }
  const targets: string[] = [];
  for (const node of nodesOf(tree)) {
    let url: string | undefined;
    if (node.type === 'link') url = node.url;
    else if (node.type === 'linkReference') url = definitions.get(node.identifier);
    else if (node.type === 'image') url = node.url;
    else if (node.type === 'imageReference') url = definitions.get(node.identifier);
    if (url === undefined) continue;
    if ((node.type === 'image' || node.type === 'imageReference') && gifUrl(url)) continue;
    const kept = safeUrl(url);
    if (kept) targets.push(kept);
  }
  return targets;
}

/**
 * The problem numbers `P123` names in `markdown`'s text (issue #38), in order,
 * each once: what `Markdown.tsx` shows as links to them. Never in code or
 * maths, nor in a link's text (a link already goes somewhere).
 */
export function problemRefs(markdown: string | Root): number[] {
  let tree: Root;
  try {
    tree = typeof markdown === 'string' ? parseMarkdown(markdown) : markdown;
  } catch {
    return [];
  }
  const found: number[] = [];
  const stack: Nodes[] = [tree];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'link' || node.type === 'linkReference') continue;
    if (node.type === 'text') {
      for (const part of splitProblemRefs(node.value)) {
        if (typeof part !== 'string' && !found.includes(part.number)) found.push(part.number);
      }
    }
    if ('children' in node) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
  return found;
}

/** The blocks whose text a preview shows: the first of them is a text's gist. */
const TEXT_BLOCKS = new Set<Nodes['type']>(['paragraph', 'heading', 'code', 'math']);

/**
 * `markdown`'s tree, or null for a text the parser can't read: nested thousands
 * of levels deep, from before such texts were refused. A preview of one must
 * not fail the page that shows it.
 */
function readableTree(markdown: string): Root | null {
  try {
    return parseMarkdown(markdown);
  } catch {
    return null;
  }
}

/**
 * A text's first paragraph (or heading, code block or formula) as plain text on
 * one line, for a one-line preview: links become their text, and no Markdown
 * syntax is left. For a text the parser can't read, its first line as written.
 */
export function gist(markdown: string): string {
  const tree = readableTree(markdown);
  if (!tree) return (markdown.split('\n').find((line) => line.trim() !== '') ?? '').trim().slice(0, 200);
  for (const node of nodesOf(tree)) {
    if (TEXT_BLOCKS.has(node.type)) return toString(node).replace(/\s+/g, ' ').trim();
  }
  return '';
}

/**
 * A text as plain text on one line, its blocks (paragraphs, headings,
 * formulas; not code) one after another, a "·" between them where one does
 * not end a sentence, cut at a word to at most `max` characters with an
 * ellipsis: a longer preview than {@link gist}, for a link's preview image.
 * For a text the parser can't read, the text as written.
 */
export function plainPreview(markdown: string, max: number): string {
  const tree = readableTree(markdown);
  if (!tree) return cutAtWord(markdown.replace(/\s+/g, ' ').trim(), max);
  const parts: string[] = [];
  let length = 0;
  for (const node of nodesOf(tree)) {
    if (!TEXT_BLOCKS.has(node.type) || node.type === 'code') continue;
    const text = toString(node, { includeHtml: false }).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const last = parts.at(-1);
    if (last !== undefined) parts.push(/[.!?:;]$/.test(last) ? ' ' : ' · ');
    parts.push(text);
    length += text.length + 3;
    if (length > max) break;
  }
  return cutAtWord(parts.join(''), max);
}

/** `text` cut at a word to at most `max` characters, with an ellipsis when cut. */
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:·–—-]+$/, '')}…`;
}
