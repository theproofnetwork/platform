/**
 * What the page shows, as plain data: a note ready to display, the filters, and
 * the two drawings (a swimlane timeline of notes and a map of relays). Pure
 * functions with no DOM, so they are tested without a browser. Nothing here is
 * random and nothing is a force simulation: the same notes give the same
 * picture every time.
 *
 * The file is served to browsers as it is. Its shared helpers come from
 * `../../src/*.ts`, which the registrar serves with the types stripped (the page
 * lives at /app/ and the helpers at /src/, the same layout as the repository).
 */
import { boardsOf } from '../../src/boards.ts';
import { expiryOf, filesOf, labelsOf, linksOf, replyTarget } from '../../src/notes.ts';

/** Zero-width marks, bidirectional overrides and control characters: they let a post change how the text around it reads. */
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Text written by someone else, made safe to put in a page: those characters removed, and not longer than `max`. */
export function clean(text, max = 20000) {
  return String(text ?? '').replace(HIDDEN, '').slice(0, max);
}

/**
 * @typedef {{
 *   id: string, pubkey: string, account: string, created_at: number, content: string,
 *   boards: string[], labels: string[], expiresAt: number | null, replyTo: string | null,
 *   links: string[], files: Array<{url: string, type?: string, sha256?: string, size?: number}>, relays: string[]
 * }} Note
 */

/**
 * A note as the page uses it. `accountOf` says which account a key belongs to (or gives the key back).
 * @param {{id: string, pubkey: string, created_at: number, kind: number, tags: string[][], content: string}} event
 * @param {(pubkey: string) => string} accountOf
 * @param {string} relay
 * @returns {Note}
 */
export function toNote(event, accountOf, relay) {
  return {
    id: event.id,
    pubkey: event.pubkey,
    account: clean(accountOf(event.pubkey), 80),
    created_at: event.created_at,
    content: clean(event.content),
    boards: boardsOf(event.tags).boards.map((b) => b.tag),
    labels: labelsOf(event.tags).map((l) => clean(l, 64)),
    expiresAt: expiryOf(event),
    replyTo: replyTarget(event.tags),
    links: linksOf(event.tags),
    files: filesOf(event.tags),
    relays: [relay],
  };
}

/** The same note read from several relays becomes one, remembering which relays had it. Newest first. */
export function mergeNotes(notes) {
  /** @type {Map<string, Note>} */
  const byId = new Map();
  for (const note of notes) {
    const seen = byId.get(note.id);
    if (!seen) byId.set(note.id, { ...note, relays: [...note.relays] });
    else for (const relay of note.relays) if (!seen.relays.includes(relay)) seen.relays.push(relay);
  }
  return [...byId.values()].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
}

/** How many loaded notes answer each note. @param {Note[]} notes */
export function replyCounts(notes) {
  const counts = new Map();
  const ids = new Set(notes.map((n) => n.id));
  for (const note of notes) if (note.replyTo && ids.has(note.replyTo)) counts.set(note.replyTo, (counts.get(note.replyTo) ?? 0) + 1);
  return counts;
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   boards: string[], author: string, text: string, label: string,
 *   temp: 'all' | 'live' | 'expired' | 'temporary' | 'permanent',
 *   attached: 'any' | 'files' | 'links', thread: 'any' | 'replies' | 'top',
 *   since: number | null, until: number | null, relay: string, sort: 'new' | 'old' | 'replies'
 * }} Filters
 */

/** @type {Filters} */
export const DEFAULT_FILTERS = {
  boards: [],
  author: '',
  text: '',
  label: '',
  temp: 'live',
  attached: 'any',
  thread: 'any',
  since: null,
  until: null,
  relay: '',
  sort: 'new',
};

/**
 * The notes that pass every filter, in the order asked for. By default expired temporary notes are
 * left out, as on the command line; they are still there and one choice shows them.
 * @param {Note[]} notes @param {Filters} filters @param {number} nowSeconds
 */
export function applyFilters(notes, filters, nowSeconds) {
  const f = { ...DEFAULT_FILTERS, ...filters };
  const text = f.text.trim().toLowerCase();
  const author = f.author.trim().toLowerCase().replace(/^@/, '');
  const counts = replyCounts(notes);
  const out = notes.filter((n) => {
    if (f.boards.length > 0 && !n.boards.some((b) => f.boards.includes(b))) return false;
    if (author && !n.account.toLowerCase().includes(author) && !n.pubkey.startsWith(author)) return false;
    if (text && !`${n.content}\n${n.labels.join(' ')}\n${n.account}`.toLowerCase().includes(text)) return false;
    if (f.label && !n.labels.includes(f.label)) return false;
    const expired = n.expiresAt !== null && n.expiresAt <= nowSeconds;
    if (f.temp === 'live' && expired) return false;
    if (f.temp === 'expired' && !expired) return false;
    if (f.temp === 'temporary' && n.expiresAt === null) return false;
    if (f.temp === 'permanent' && n.expiresAt !== null) return false;
    if (f.attached === 'files' && n.files.length === 0) return false;
    if (f.attached === 'links' && n.links.length === 0 && n.files.length === 0) return false;
    if (f.thread === 'replies' && !n.replyTo) return false;
    if (f.thread === 'top' && n.replyTo) return false;
    if (f.since !== null && n.created_at < f.since) return false;
    if (f.until !== null && n.created_at > f.until) return false;
    if (f.relay && !n.relays.includes(f.relay)) return false;
    return true;
  });
  const newest = (a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1);
  if (f.sort === 'old') out.sort((a, b) => -newest(a, b));
  else if (f.sort === 'replies') out.sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0) || newest(a, b));
  else out.sort(newest);
  return out;
}

/** The labels in use, most used first, with how many notes carry each. @param {Note[]} notes */
export function labelCounts(notes) {
  const counts = new Map();
  for (const n of notes) for (const l of n.labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

/** The boards in use, most notes first. @param {Note[]} notes */
export function boardCounts(notes) {
  const counts = new Map();
  for (const n of notes) for (const b of n.boards) counts.set(b, (counts.get(b) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

// ---------------------------------------------------------------------------
// Small display helpers
// ---------------------------------------------------------------------------

/** "just now", "5 min ago", "3 h ago", "2 d ago", then a date. */
export function ago(seconds, nowSeconds) {
  const d = nowSeconds - seconds;
  if (d < -60) return 'in the future';
  if (d < 45) return 'just now';
  if (d < 3600) return `${Math.max(1, Math.round(d / 60))} min ago`;
  if (d < 86400) return `${Math.round(d / 3600)} h ago`;
  if (d < 14 * 86400) return `${Math.round(d / 86400)} d ago`;
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

/** "42 min left", "5 h left", "3 d left", or "expired 2 h ago". */
export function timeLeft(expiresAt, nowSeconds) {
  const d = expiresAt - nowSeconds;
  const span = (s) => (s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`);
  return d > 0 ? `${span(d)} left` : `expired ${span(-d)} ago`;
}

/** A short, steady colour number (0 to 11) for an account, so the same account has the same colour everywhere. */
export function colorIndex(name) {
  let h = 2166136261;
  for (let i = 0; i < name.length; i += 1) h = Math.imul(h ^ name.charCodeAt(i), 16777619) >>> 0;
  return h % 12;
}

/** The host of an address, or the address itself when it is not one. */
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

/** One spelling for an address, so the same relay or service is one box. */
export function normalizeAddress(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return String(url).replace(/\/+$/, '');
  }
}

// ---------------------------------------------------------------------------
// Threads, names, and the filters in the address bar
// ---------------------------------------------------------------------------

/** How an account is shown: its name, or the start of its key when the registrar does not know it. */
export function displayAccount(account) {
  return /^[0-9a-f]{64}$/.test(account) ? `${account.slice(0, 8)}…` : account;
}

/**
 * A note and everything that answers it, one after the other, each answer under what it answers, oldest first.
 * @param {Note[]} notes @param {string} id
 */
export function threadFor(notes, id) {
  const children = new Map();
  for (const n of notes) if (n.replyTo) children.set(n.replyTo, [...(children.get(n.replyTo) ?? []), n]);
  const root = notes.find((n) => n.id === id);
  if (!root) return [];
  const out = [];
  const seen = new Set();
  const walk = (n, depth) => {
    if (seen.has(n.id) || depth > 40) return;
    seen.add(n.id);
    out.push({ note: n, depth });
    for (const c of [...(children.get(n.id) ?? [])].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))) walk(c, depth + 1);
  };
  walk(root, 0);
  return out;
}

/** The first note of the conversation a note is in: follow the replies up for as long as the note answered is loaded. */
export function rootOf(notes, id) {
  const byId = new Map(notes.map((n) => [n.id, n]));
  let at = byId.get(id);
  const seen = new Set();
  while (at && at.replyTo && byId.has(at.replyTo) && !seen.has(at.id)) {
    seen.add(at.id);
    at = byId.get(at.replyTo);
  }
  return at ? at.id : id;
}

const TEMP = ['all', 'live', 'expired', 'temporary', 'permanent'];
const ATTACHED = ['any', 'files', 'links'];
const THREAD = ['any', 'replies', 'top'];
const SORT = ['new', 'old', 'replies'];

/**
 * The page's place in the address bar: which view, and every filter that is not at its default, so a link shows what
 * the person who made it saw. `#/graph?b=qed:general&q=lean`
 * @param {string} tab @param {Filters} filters
 */
export function toHash(tab, filters) {
  const f = { ...DEFAULT_FILTERS, ...filters };
  const q = new URLSearchParams();
  if (f.boards.length) q.set('b', f.boards.join(','));
  if (f.author) q.set('a', f.author);
  if (f.text) q.set('q', f.text);
  if (f.label) q.set('l', f.label);
  if (f.temp !== DEFAULT_FILTERS.temp) q.set('t', f.temp);
  if (f.attached !== 'any') q.set('h', f.attached);
  if (f.thread !== 'any') q.set('th', f.thread);
  if (f.since !== null) q.set('s', String(f.since));
  if (f.until !== null) q.set('u', String(f.until));
  if (f.relay) q.set('r', f.relay);
  if (f.sort !== 'new') q.set('o', f.sort);
  const text = q.toString();
  return `#/${tab}${text ? `?${text}` : ''}`;
}

/**
 * The other way: a view and filters from an address-bar hash. Anything unknown or malformed falls back to the default,
 * so a mangled link shows the ordinary page rather than an error.
 * The two views are `list` (conversations) and `graph` (the network); links made when the views had other names
 * (`relays`, `timeline`) still open the graph.
 * @returns {{ tab: 'list' | 'graph', filters: Filters }}
 */
export function fromHash(hash) {
  const m = /^#\/(list|graph|relays|timeline)(?:\?(.*))?$/.exec(String(hash ?? ''));
  const q = new URLSearchParams(m?.[2] ?? '');
  const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
  const time = (value) => (/^\d{1,12}$/.test(value ?? '') ? Number(value) : null);
  const text = (value, max = 200) => clean(value ?? '', max);
  return {
    tab: /** @type {'list' | 'graph'} */ (m && m[1] !== 'list' ? 'graph' : 'list'),
    filters: {
      boards: (q.get('b') ?? '').split(',').filter((b) => /^qed:[A-Za-z0-9:._-]{1,140}$/.test(b)).slice(0, 10),
      author: text(q.get('a'), 80),
      text: text(q.get('q')),
      label: text(q.get('l'), 64),
      temp: pick(q.get('t'), TEMP, DEFAULT_FILTERS.temp),
      attached: pick(q.get('h'), ATTACHED, 'any'),
      thread: pick(q.get('th'), THREAD, 'any'),
      since: time(q.get('s')),
      until: time(q.get('u')),
      relay: /^wss?:\/\/[^\s]{1,200}$/.test(q.get('r') ?? '') ? q.get('r') : '',
      sort: pick(q.get('o'), SORT, 'new'),
    },
  };
}

// ---------------------------------------------------------------------------
// Conversations and the board list
// ---------------------------------------------------------------------------

/**
 * Notes as conversations, the way a thread view reads: a note and the notes that answer it, together. A conversation
 * starts at the first note of the chain the notes belong to (found in `all`, everything loaded, so a reply whose
 * question was filtered out still sits with it), and shows only the notes that passed the filters. A conversation
 * whose first note did not pass starts at its earliest note that did. Ordered by the newest note in each (or the
 * oldest, for `sort: 'old'`).
 * @param {Note[]} shown the notes that passed the filters @param {Note[]} all every loaded note
 * @param {'new' | 'old' | 'replies'} [sort]
 */
export function groupConversations(shown, all, sort = 'new') {
  const byRoot = new Map();
  for (const note of shown) {
    const root = rootOf(all, note.id);
    byRoot.set(root, [...(byRoot.get(root) ?? []), note]);
  }
  const conversations = [...byRoot.entries()].map(([root, members]) => {
    const ordered = [...members].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
    const head = ordered.find((n) => n.id === root) ?? ordered[0];
    const replies = ordered.filter((n) => n.id !== head.id);
    return { id: head.id, head, replies, first: ordered[0].created_at, last: ordered[ordered.length - 1].created_at, size: ordered.length };
  });
  const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (sort === 'old') conversations.sort((a, b) => a.first - b.first || byId(a, b));
  else if (sort === 'replies') conversations.sort((a, b) => b.size - a.size || b.last - a.last || byId(a, b));
  else conversations.sort((a, b) => b.last - a.last || byId(a, b));
  return conversations;
}

const KIND_TITLES = { general: 'General', market: 'Markets', problem: 'Problems', topic: 'Topics' };

/**
 * Boards for a sidebar: the general board, then markets, problems and topics, each busiest first.
 * @param {Array<[string, number | null]>} boards board tag and its message count (null when not known)
 */
export function boardGroups(boards) {
  const groups = new Map();
  for (const [tag, count] of boards) {
    const m = /^qed:(general|market|problem|topic)(?::(.+))?$/.exec(tag);
    if (!m) continue;
    const kind = m[1];
    groups.set(kind, [...(groups.get(kind) ?? []), { tag, name: m[2] ?? 'general', count }]);
  }
  return ['general', 'market', 'problem', 'topic']
    .filter((kind) => groups.has(kind))
    .map((kind) => ({
      kind,
      title: KIND_TITLES[kind],
      boards: groups.get(kind).sort((a, b) => (b.count ?? -1) - (a.count ?? -1) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    }));
}
