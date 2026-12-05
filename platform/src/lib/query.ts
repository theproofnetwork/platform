/**
 * The home page's search syntax, parsed into a tree. Pure and client-safe;
 * `views.listMarkets` compiles the tree to SQL, always with bound parameters.
 * Ported from acceptodds, with this platform's fields.
 *
 * `key:value` filters, quoted values, `-` to negate a word, phrase, filter or
 * group, `OR` between terms, parentheses to group, and a plain AND between
 * everything else.
 *
 *     collatz theorem:Collatz yes>=60 -status:resolved
 *     (verifier:lean OR repo:mathlib) "prime gaps" due<2027
 *
 * Words and phrases are full-text search over the challenge
 * (`challenges.search_vector`): next to each other in one AND they are merged
 * into a single `websearch_to_tsquery` string, so a stop word among them is
 * dropped rather than matching nothing, and the last word still matches as a
 * prefix (`lib/search.ts`). A `key:` that is not a field below is just text.
 * A known field whose value can't be read (`p=np`: `p` is `yes`, which takes
 * a number) is searched as text instead, as if quoted, and listed in `asText`
 * for the page to say so (#275): people search before reading the syntax. One
 * with no value is dropped with an error.
 */

import { prefixTsquery } from './search';
import { normalizeTag } from './tags';

export const TEXT_FIELDS = ['title', 'theorem', 'module', 'repo', 'verifier', 'creator'] as const;
export const NUMBER_FIELDS = ['yes', 'volume', 'trades'] as const;
export const SEARCH_FIELDS = [...TEXT_FIELDS, 'tag', 'status', 'due', ...NUMBER_FIELDS] as const;
export type SearchField = (typeof SEARCH_FIELDS)[number];

/** Every name a field answers to. The first spelling of each is its own name. */
const ALIASES: Record<string, SearchField> = {
  title: 'title',
  t: 'title',
  theorem: 'theorem',
  thm: 'theorem',
  lean: 'theorem',
  module: 'module',
  mod: 'module',
  repo: 'repo',
  repository: 'repo',
  verifier: 'verifier',
  ver: 'verifier',
  creator: 'creator',
  by: 'creator',
  tag: 'tag',
  tags: 'tag',
  status: 'status',
  s: 'status',
  due: 'due',
  deadline: 'due',
  yes: 'yes',
  p: 'yes',
  chance: 'yes',
  volume: 'volume',
  vol: 'volume',
  trades: 'trades',
  fills: 'trades',
};

/** One line per field, for the syntax help. */
export const FIELD_HELP: { field: SearchField; aliases: string[]; example: string; means: string }[] = [
  { field: 'title', aliases: ['t'], example: 'title:collatz', means: 'title contains' },
  {
    field: 'theorem',
    aliases: ['thm', 'lean'],
    example: 'theorem:twin_prime',
    means: 'the Lean theorem’s name contains',
  },
  { field: 'module', aliases: ['mod'], example: 'module:NumberTheory', means: 'the Lean module contains' },
  { field: 'repo', aliases: ['repository'], example: 'repo:mathlib', means: 'the challenge’s repository contains' },
  { field: 'verifier', aliases: ['ver'], example: 'verifier:lean', means: 'the verifier’s name contains' },
  { field: 'creator', aliases: ['by'], example: 'by:alice', means: 'the market’s creator’s handle contains' },
  {
    field: 'tag',
    aliases: ['tags'],
    example: 'tag:"millennium problem"',
    means: 'the problem has this tag (case, dashes and spaces don’t matter)',
  },
  {
    field: 'status',
    aliases: ['s'],
    example: 'status:closed',
    means: 'open, closed (past due, verifying) or resolved',
  },
  { field: 'due', aliases: ['deadline'], example: 'due<2027-06', means: 'the due date: a year, month or day, UTC' },
  { field: 'yes', aliases: ['p', 'chance'], example: 'yes>=70', means: 'the YES price, in %' },
  { field: 'volume', aliases: ['vol'], example: 'volume>100', means: '$𝕚 traded' },
  { field: 'trades', aliases: ['fills'], example: 'trades>=5', means: 'number of fills' },
];

/**
 * A market list's orders (issue #18), most useful
 * first:
 *
 * - `relevance`: how well the challenge matches the search's words ({@link rankTerms});
 * - `new`: newest first;
 * - `participants`: the most accounts that traded or commented in the last week
 *   (`server/participants.ts`): people, which a trade and its reverse can't fake
 *   as they could a count of trades or volume;
 * - `ending`: the closest to being decided: unresolved first, the earliest due date first;
 * - `active`: the latest trade or comment first;
 * - `trending`: only open markets that accounts moved their positions in lately,
 *   the most accounts first (`server/trending.ts`); not in the home page's menu,
 *   which shows it as its own section (issue #76);
 * - `uncertain`: the YES price nearest 50% first, where traders disagree most (#28);
 * - `likely` / `unlikely`: the highest / lowest YES price first, statements believed true or not (#28);
 * - `resolved`: the latest resolved first (#28);
 * - `volume`: the most traded first, by size; in a grouped list a problem by all its markets together. The home
 *   page's default order. Trading back and forth adds to it (#24's review): it says where money moved, not how many
 *   people believe something.
 *
 * The price sorts put resolved markets last: their 0% or 100% says what happened, not what traders believe.
 */
export const MARKET_SORTS = [
  'relevance',
  'new',
  'participants',
  'ending',
  'active',
  'trending',
  'uncertain',
  'likely',
  'unlikely',
  'resolved',
  'volume',
] as const;
export type MarketSort = (typeof MARKET_SORTS)[number];

export const STATUS_VALUES = ['open', 'closed', 'resolved', 'voided'] as const;
export type StatusValue = (typeof STATUS_VALUES)[number];

export type CompareOp = '=' | '!=' | '>' | '<' | '>=' | '<=';

export type SearchNode =
  | { kind: 'and'; items: SearchNode[] }
  | { kind: 'or'; items: SearchNode[] }
  | { kind: 'not'; item: SearchNode }
  /**
   * Full text. `include` and `exclude` are `websearch_to_tsquery` fragments
   * — a word, or a `"quoted phrase"` — without their `-`.
   */
  | { kind: 'text'; include: string[]; exclude: string[] }
  /** A text field: contains (`=`) or does not (`!=`), case-insensitively. */
  | { kind: 'match'; field: (typeof TEXT_FIELDS)[number]; op: '=' | '!='; value: string }
  | { kind: 'param'; key: string; op: '=' | '!='; value: string }
  | { kind: 'status'; op: '=' | '!='; value: StatusValue }
  /** The problem has the tag (`=`) or not (`!=`); `value` is normalized (`lib/tags.ts`). */
  | { kind: 'tag'; op: '=' | '!='; value: string }
  /** A due date compared with a UTC day, month or year: `[from, to)`, ISO strings. */
  | { kind: 'due'; op: CompareOp; from: string; to: string }
  /** `value` is a plain decimal string: a percentage, an amount, or a count. */
  | { kind: 'compare'; field: (typeof NUMBER_FIELDS)[number]; op: CompareOp; value: string };

export interface ParsedSearch {
  /** `null` when nothing searchable is left. */
  node: SearchNode | null;
  /** One line per term that was dropped, for the page to show. */
  errors: string[];
  /**
   * Filters whose value couldn't be read, searched as text instead (#275):
   * each as typed (`raw`) and one line on why (`line`).
   */
  asText: { raw: string; line: string }[];
  /** Fields the query filters on, so the page can step its own filters aside. */
  fields: Set<SearchField>;
}

// ---------------------------------------------------------------------------
// tokens
// ---------------------------------------------------------------------------

type Token =
  | { t: '('; neg: boolean }
  | { t: ')' }
  | { t: 'or' }
  | { t: 'word'; neg: boolean; text: string }
  | { t: 'phrase'; neg: boolean; text: string }
  | { t: 'field'; neg: boolean; key: string; op: string; value: string; raw: string };

const FIELD = /^(param\.[a-z][a-z0-9_]{0,31}|[a-z]+)(!=|>=|<=|:|=|>|<)/i;

function tokenize(input: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = input.length;
  const isSpace = (c: string) => /\s/.test(c);
  // A bare run: up to whitespace or a paren.
  const bare = () => {
    const start = i;
    while (i < n && !isSpace(input[i]) && input[i] !== '(' && input[i] !== ')') i += 1;
    return input.slice(start, i);
  };
  // A quoted run starting at the quote at `i`; unterminated runs to the end.
  const quoted = () => {
    const q = input[i];
    const end = input.indexOf(q, i + 1);
    const text = input.slice(i + 1, end < 0 ? n : end);
    i = end < 0 ? n : end + 1;
    return text;
  };

  while (i < n) {
    const c = input[i];
    if (isSpace(c)) {
      i += 1;
      continue;
    }
    if (c === ')') {
      out.push({ t: ')' });
      i += 1;
      continue;
    }
    let neg = false;
    if (c === '-' && i + 1 < n && !isSpace(input[i + 1])) {
      neg = true;
      i += 1;
    }
    const d = input[i];
    if (d === '(') {
      out.push({ t: '(', neg });
      i += 1;
    } else if (d === '"' || d === '`') {
      out.push({ t: 'phrase', neg, text: quoted() });
    } else {
      const start = i;
      const head = FIELD.exec(input.slice(i));
      if (head && (head[1].toLowerCase().startsWith('param.') || Object.hasOwn(ALIASES, head[1].toLowerCase()))) {
        i += head[0].length;
        const value = i < n && (input[i] === '"' || input[i] === '`') ? quoted() : bare();
        out.push({ t: 'field', neg, key: head[1].toLowerCase(), op: head[2], value, raw: input.slice(start, i) });
      } else {
        const text = bare();
        if (!neg && /^or$/i.test(text)) out.push({ t: 'or' });
        else if (text !== '') out.push({ t: 'word', neg, text });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------

const NUMBER = /^\d{1,12}(\.\d{1,6})?$/;

/**
 * A websearch fragment. Quotes inside it are dropped (they would open a
 * phrase) — in a word without leaving a space, which could start a `-word`
 * the person never wrote — and one with no letter or digit is nothing:
 * websearch would read a lone `-` as an operator.
 */
function fragment(text: string, phrase: boolean): string | null {
  const clean = phrase
    ? text.replace(/["`]/g, ' ').replace(/\s+/g, ' ').trim()
    : text.replace(/["`]/g, '').replace(/^-+/, '');
  if (!/[\p{L}\p{N}]/u.test(clean)) return null;
  return phrase ? `"${clean}"` : clean;
}

/** A UTC year, month or day as the half-open range `[from, to)`; `null` if it is not one. */
export function dateRange(value: string): { from: string; to: string } | null {
  const m = /^(\d{4})(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  // Four-digit years Postgres reads back as written: 9999's end would be year 10000.
  if (year < 1000 || year > 9998) return null;
  const month = m[2] === undefined ? null : Number(m[2]);
  const day = m[3] === undefined ? null : Number(m[3]);
  if (month !== null && (month < 1 || month > 12)) return null;
  const from = new Date(Date.UTC(year, (month ?? 1) - 1, day ?? 1));
  // A day that rolls over (2027-02-30) is not a day.
  if (day !== null && from.getUTCDate() !== day) return null;
  const to =
    day !== null
      ? new Date(Date.UTC(year, month! - 1, day + 1))
      : month !== null
        ? new Date(Date.UTC(year, month, 1))
        : new Date(Date.UTC(year + 1, 0, 1));
  return { from: from.toISOString(), to: to.toISOString() };
}

function isTextField(f: SearchField): f is (typeof TEXT_FIELDS)[number] {
  return (TEXT_FIELDS as readonly string[]).includes(f);
}

/**
 * A filter's node, or `null` with why: in `empty` when it has no value (it is
 * dropped), in `unreadable` when its value can't be read (it is searched as
 * text instead).
 */
function fieldNode(tok: Extract<Token, { t: 'field' }>, empty: string[], unreadable: string[]): SearchNode | null {
  const field = ALIASES[tok.key];
  // `p` alone doesn't tell the reader it is `yes`.
  const name = tok.key === field ? field : `${tok.key}, short for ${field},`;
  let op = (tok.op === ':' ? '=' : tok.op) as CompareOp;
  let value = tok.value.trim();
  // `volume:>0`, as GitHub writes it, means `volume>0`. Number and date fields
  // only: a text field's value may start with `<`.
  const colonOp = /^(!=|>=|<=|=|>|<)/.exec(value);
  if (tok.op === ':' && colonOp && (field === 'due' || (NUMBER_FIELDS as readonly string[]).includes(field))) {
    op = colonOp[1] as CompareOp;
    value = value.slice(colonOp[1].length).trim();
  }
  if (value === '') {
    empty.push(`“${tok.raw}”: no value`);
    return null;
  }
  if (tok.key.startsWith('param.')) {
    if (op === '=' || op === '!=') return { kind: 'param', key: tok.key.slice(6), op, value };
    unreadable.push(`“${tok.raw}”: ${tok.key} takes : or !=`);
    return null;
  }
  if (isTextField(field)) {
    if (op !== '=' && op !== '!=') {
      unreadable.push(`“${tok.raw}”: ${name} takes : or !=`);
      return null;
    }
    return { kind: 'match', field, op, value };
  }
  if (field === 'tag') {
    const tag = normalizeTag(value);
    if (tag === null) {
      unreadable.push(`“${tok.raw}”: not a tag`);
      return null;
    }
    if (op !== '=' && op !== '!=') {
      unreadable.push(`“${tok.raw}”: ${name} takes : or !=`);
      return null;
    }
    return { kind: 'tag', op, value: tag };
  }
  if (field === 'status') {
    const v = value.toLowerCase();
    if (!(STATUS_VALUES as readonly string[]).includes(v)) {
      unreadable.push(`“${tok.raw}”: ${name} is ${STATUS_VALUES.join(', ')}`);
      return null;
    }
    if (op !== '=' && op !== '!=') {
      unreadable.push(`“${tok.raw}”: ${name} takes : or !=`);
      return null;
    }
    return { kind: 'status', op, value: v as StatusValue };
  }
  if (field === 'due') {
    const range = dateRange(value);
    if (!range) {
      unreadable.push(`“${tok.raw}”: ${name} takes a date: 2027, 2027-06 or 2027-06-30`);
      return null;
    }
    return { kind: 'due', op, ...range };
  }
  const number = field === 'yes' ? value.replace(/%$/, '') : value;
  if (!NUMBER.test(number) || (field === 'trades' && number.includes('.'))) {
    unreadable.push(`“${tok.raw}”: ${name} takes ${field === 'trades' ? 'a whole number' : 'a number'}`);
    return null;
  }
  if (field === 'yes' && Number(number) > 100) {
    unreadable.push(`“${tok.raw}”: ${name} is a percentage, 0–100`);
    return null;
  }
  return { kind: 'compare', field, op, value: number };
}

/**
 * `-node`. A text node is the AND of its fragments, so only a single fragment
 * negates by switching sides: `-(a b)` is "not both", not "neither".
 */
function negate(node: SearchNode): SearchNode {
  if (node.kind === 'text' && node.include.length + node.exclude.length === 1) {
    return { kind: 'text', include: node.exclude, exclude: node.include };
  }
  if (node.kind === 'not') return node.item;
  return { kind: 'not', item: node };
}

/**
 * An AND's children with their text merged into one node, then flattened:
 * one child is itself, none is nothing.
 */
function and(items: SearchNode[]): SearchNode | null {
  const include: string[] = [];
  const exclude: string[] = [];
  const rest: SearchNode[] = [];
  for (const item of items) {
    // A text node is already an AND of its fragments.
    if (item.kind === 'text') {
      include.push(...item.include);
      exclude.push(...item.exclude);
    } else if (item.kind === 'and') rest.push(...item.items);
    else rest.push(item);
  }
  const all = include.length + exclude.length > 0 ? [{ kind: 'text', include, exclude } as SearchNode, ...rest] : rest;
  if (all.length === 0) return null;
  return all.length === 1 ? all[0] : { kind: 'and', items: all };
}

function or(items: SearchNode[]): SearchNode | null {
  const flat = items.flatMap((i) => (i.kind === 'or' ? i.items : [i]));
  if (flat.length === 0) return null;
  return flat.length === 1 ? flat[0] : { kind: 'or', items: flat };
}

/**
 * Most terms a query keeps. Each one is a predicate checked on every market
 * (`views.searchPredicate`); in acceptodds an anonymous 200-character chain of
 * ~40 `OR`ed words cost seconds of database time per request. Words in one
 * AND merge into a single term first, so a long plain query is one.
 */
export const MAX_SEARCH_TERMS = 8;

/** `node` with only its first `max` terms (leaves), in reading order. */
function capTerms(node: SearchNode | null, max: number): { node: SearchNode | null; dropped: number } {
  let kept = 0;
  let dropped = 0;
  const walk = (n: SearchNode): SearchNode | null => {
    switch (n.kind) {
      case 'and':
      case 'or': {
        const items = n.items.map(walk).filter((i): i is SearchNode => i !== null);
        return n.kind === 'and' ? and(items) : or(items);
      }
      case 'not': {
        const item = walk(n.item);
        return item === null ? null : { kind: 'not', item };
      }
      default:
        if (kept >= max) {
          dropped += 1;
          return null;
        }
        kept += 1;
        return n;
    }
  };
  return { node: node === null ? null : walk(node), dropped };
}

/**
 * The query as a tree. Forgiving: an unmatched `)` is ignored, a missing one
 * is implied at the end, a dangling `OR` is dropped, a filter with a bad
 * value is searched as text, one with none is dropped with an error, and so
 * is every term past {@link MAX_SEARCH_TERMS}.
 * Never throws.
 */
export function parseSearch(input: string): ParsedSearch {
  const tokens = tokenize(input);
  const errors: string[] = [];
  const asText: { raw: string; line: string }[] = [];
  const fields = new Set<SearchField>();
  let pos = 0;

  // or := and (OR and)* ; and := unary* ; stops at ')' (consumed by the caller).
  const parseOr = (depth: number): SearchNode | null => {
    const branches: SearchNode[] = [];
    let current: SearchNode[] = [];
    const close = () => {
      const node = and(current);
      if (node) branches.push(node);
      current = [];
    };
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.t === ')') {
        if (depth > 0) break;
        pos += 1; // unmatched: ignored
        continue;
      }
      pos += 1;
      if (tok.t === 'or') {
        close();
        continue;
      }
      let node: SearchNode | null;
      if (tok.t === '(') {
        node = parseOr(depth + 1);
        if (tokens[pos]?.t === ')') pos += 1;
      } else if (tok.t === 'field') {
        const unreadable: string[] = [];
        node = fieldNode(tok, errors, unreadable);
        if (node && Object.hasOwn(ALIASES, tok.key)) fields.add(ALIASES[tok.key]);
        else if (unreadable.length > 0) {
          // Not a filter after all: the text as typed, as a phrase (#275).
          const f = fragment(tok.raw, true);
          node = f === null ? null : { kind: 'text', include: [f], exclude: [] };
          asText.push(...unreadable.map((line) => ({ raw: tok.raw, line })));
        }
      } else {
        const f = fragment(tok.text, tok.t === 'phrase');
        node = f === null ? null : { kind: 'text', include: [f], exclude: [] };
      }
      if (node) current.push('neg' in tok && tok.neg ? negate(node) : node);
    }
    close();
    return or(branches);
  };

  const capped = capTerms(parseOr(0), MAX_SEARCH_TERMS);
  if (capped.dropped > 0) {
    errors.push(`${capped.dropped} more term${capped.dropped === 1 ? '' : 's'}: at most ${MAX_SEARCH_TERMS} are used`);
    // A dropped `status:` no longer moves the page's own filter aside.
    fields.clear();
    const collect = (n: SearchNode) => {
      if (n.kind === 'and' || n.kind === 'or') n.items.forEach(collect);
      else if (n.kind === 'not') collect(n.item);
      else if (n.kind === 'status') fields.add('status');
      else if (n.kind === 'due') fields.add('due');
      else if (n.kind === 'tag') fields.add('tag');
      else if (n.kind === 'match' || n.kind === 'compare') fields.add(n.field);
    };
    if (capped.node) collect(capped.node);
  }
  return { node: capped.node, errors, asText, fields };
}

/**
 * The home page's note on filters searched as text (#275), or `null`: what was
 * searched and why, then the quoted form, which always searches text as typed.
 */
export function asTextNote(asText: ParsedSearch['asText']): { text: string; quoted: string } | null {
  if (asText.length === 0) return null;
  const why = asText.map((a) => `“${a.raw}” (${a.line.replace(`“${a.raw}”: `, '')})`).join(', ');
  return {
    text: `Searched as text, not as ${asText.length === 1 ? 'a filter' : 'filters'}: ${why}. Quotes always search what you type:`,
    quoted: `"${asText[0].raw}"`,
  };
}

// ---------------------------------------------------------------------------
// reading the tree
// ---------------------------------------------------------------------------

/** A text node's `websearch_to_tsquery` string. */
export function websearchOf(node: { include: string[]; exclude: string[] }): string {
  return [...node.include, ...node.exclude.map((f) => `-${f}`)].join(' ');
}

/**
 * The prefix alternative for a text node (`lib/search.ts`): its words ANDed,
 * the last as a prefix. Only for positive words; a phrase or a negation keeps
 * exact websearch semantics.
 */
export function prefixOf(node: { include: string[]; exclude: string[] }): string | null {
  return node.exclude.length === 0 ? prefixTsquery(node.include.join(' ')) : null;
}

/**
 * The words and phrases a search looks for, to rank its results by relevance:
 * the `include` fragments of its text nodes, except under a negation. Empty
 * when it has none (only filters or exclusions), which means no relevance.
 */
export function rankTerms(node: SearchNode | null): string[] {
  if (!node) return [];
  switch (node.kind) {
    case 'and':
    case 'or':
      return node.items.flatMap(rankTerms);
    case 'text':
      return node.include;
    default:
      return [];
  }
}

/** `%value%` for ILIKE, with `\`, `%` and `_` escaped (backslash is ILIKE's default escape). */
export function containsPattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
