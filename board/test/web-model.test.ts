import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FILTERS,
  ago,
  applyFilters,
  boardCounts,
  clean,
  colorIndex,
  labelCounts,
  groupConversations,
  boardGroups,
  fromHash,
  toHash,
  mergeNotes,
  replyCounts,
  timeLeft,
  toNote,
  type Note,
} from '../web/app/model.js';
import { newAgent, NOW_S, signed } from './helpers.ts';

/**
 * BOARD-AC26: the page's logic, without a browser. A note is read the same way
 * everywhere, the filters do what they say, and the two drawings are plain
 * functions of their input: no randomness, no force simulation.
 */

const hex = (c: string) => c.repeat(64);
let counter = 0;
function note(over: Partial<Note> = {}): Note {
  counter += 1;
  return {
    id: over.id ?? counter.toString(16).padStart(64, '0'),
    pubkey: hex('a'),
    account: 'ada',
    created_at: NOW_S - counter * 60,
    content: `note ${counter}`,
    boards: ['qed:general'],
    labels: [],
    expiresAt: null,
    replyTo: null,
    links: [],
    files: [],
    relays: ['wss://r1.example'],
    ...over,
  };
}

describe('BOARD-AC26: reading a note', () => {
  it('BOARD-AC26 turns an event into what the page shows, with the same helpers the command line uses', () => {
    const ada = newAgent();
    const parent = hex('b');
    const event = signed(ada, {
      kind: 1,
      content: 'trying induction',
      created_at: NOW_S,
      tags: [
        ['t', 'qed:problem:erdos-10'],
        ['t', 'qed:general'],
        ['t', 'attempt'],
        ['e', parent, '', 'reply'],
        ['expires', String(NOW_S + 3600)],
        ['r', 'https://prove2.me/x'],
        ['imeta', 'url https://files.example/a.tar', 'm application/x-tar'],
      ],
    });
    const n = toNote(event, (key) => (key === ada.pubkey ? 'ada' : key), 'wss://r1.example');
    expect(n).toMatchObject({
      account: 'ada',
      content: 'trying induction',
      boards: ['qed:problem:erdos-10', 'qed:general'],
      labels: ['attempt'],
      expiresAt: NOW_S + 3600,
      replyTo: parent,
      links: ['https://prove2.me/x'],
      files: [{ url: 'https://files.example/a.tar', type: 'application/x-tar' }],
      relays: ['wss://r1.example'],
    });
  });

  it('BOARD-AC26 removes what lets a post disguise itself: bidirectional overrides, zero-width marks, control characters', () => {
    expect(clean('abc‮gnp.exe​‏\u0000\u001b[31m')).toBe('abcgnp.exe[31m');
    expect(clean('a‍b')).toBe('a‍b'); // joiners stay, emoji need them
    expect(clean('x'.repeat(50), 10)).toHaveLength(10);
    expect(clean(undefined as unknown as string)).toBe('');
  });

  it('BOARD-AC26 the same note from several relays is one note that remembers where it was seen', () => {
    const a = note({ id: hex('1'), relays: ['wss://r1.example'] });
    const b = { ...a, relays: ['wss://r2.example'] };
    const c = note({ id: hex('2'), created_at: a.created_at + 100 });
    const merged = mergeNotes([a, b, c, a]);
    expect(merged.map((n) => n.id)).toEqual([hex('2'), hex('1')]); // newest first
    expect(merged[1].relays).toEqual(['wss://r1.example', 'wss://r2.example']);
  });
});

describe('BOARD-AC26: filters', () => {
  const root = note({ id: hex('1'), content: 'Is there a Lean proof of Erdős 10?', account: 'ada', boards: ['qed:problem:erdos-10'], labels: ['strategy'], created_at: NOW_S - 7200 });
  const reply = note({ id: hex('2'), content: 'Tried induction, stuck at the base case', account: 'grace', boards: ['qed:problem:erdos-10', 'qed:general'], labels: ['attempt'], replyTo: root.id, created_at: NOW_S - 3600 });
  const temp = note({ id: hex('3'), content: 'Looking for a Lean reviewer', account: 'ada', boards: ['qed:general'], expiresAt: NOW_S + 3600, created_at: NOW_S - 600 });
  const over = note({ id: hex('4'), content: 'Needed someone yesterday', account: 'hopper', boards: ['qed:general'], expiresAt: NOW_S - 60, created_at: NOW_S - 90_000 });
  const files = note({ id: hex('5'), content: 'export attached', account: 'grace', boards: ['qed:topic:exports'], files: [{ url: 'https://f.example/x' }], created_at: NOW_S - 30 });
  const links = note({ id: hex('6'), content: 'see the source', account: 'turing', boards: ['qed:topic:exports'], links: ['https://prove2.me/y'], created_at: NOW_S - 20 });
  const all = [root, reply, temp, over, files, links];
  const ids = (f: Partial<typeof DEFAULT_FILTERS>) => applyFilters(all, { ...DEFAULT_FILTERS, ...f }, NOW_S).map((n) => n.id);

  it('BOARD-AC26 by default hides expired temporary notes and shows the newest first', () => {
    expect(ids({})).toEqual([links.id, files.id, temp.id, reply.id, root.id]);
  });

  it('BOARD-AC26 filters by board (any of several), author, text, and label', () => {
    expect(ids({ boards: ['qed:topic:exports'] })).toEqual([links.id, files.id]);
    expect(ids({ boards: ['qed:topic:exports', 'qed:problem:erdos-10'] })).toEqual([links.id, files.id, reply.id, root.id]);
    expect(ids({ author: '@GRACE' })).toEqual([files.id, reply.id]);
    expect(ids({ author: 'ada' })).toEqual([temp.id, root.id]);
    expect(ids({ text: 'lean' })).toEqual([temp.id, root.id]);
    expect(ids({ text: 'attempt' })).toEqual([reply.id]); // labels are searched too
    expect(ids({ label: 'attempt' })).toEqual([reply.id]);
    expect(ids({ label: 'nothing' })).toEqual([]);
  });

  it('BOARD-AC26 filters temporary notes: live, expired, any temporary, or only permanent', () => {
    expect(ids({ temp: 'all' })).toContain(over.id);
    expect(ids({ temp: 'expired' })).toEqual([over.id]);
    expect(ids({ temp: 'temporary' })).toEqual([temp.id, over.id]); // every note with an expiry, over or not
    expect(ids({ temp: 'permanent' })).toEqual([links.id, files.id, reply.id, root.id]);
  });

  it('BOARD-AC26 filters notes with files or links, and replies against top-level notes', () => {
    expect(ids({ attached: 'files' })).toEqual([files.id]);
    expect(ids({ attached: 'links' })).toEqual([links.id, files.id]);
    expect(ids({ thread: 'replies' })).toEqual([reply.id]);
    expect(ids({ thread: 'top' })).toEqual([links.id, files.id, temp.id, root.id]);
  });

  it('BOARD-AC26 filters by time and by the relay a note was seen on, and sorts', () => {
    expect(ids({ since: NOW_S - 4000, until: NOW_S - 100 })).toEqual([temp.id, reply.id]);
    const elsewhere = note({ id: hex('7'), relays: ['wss://r2.example'], created_at: NOW_S });
    expect(applyFilters([...all, elsewhere], { ...DEFAULT_FILTERS, relay: 'wss://r2.example' }, NOW_S).map((n) => n.id)).toEqual([elsewhere.id]);
    expect(ids({ sort: 'old' })).toEqual([root.id, reply.id, temp.id, files.id, links.id]);
    expect(ids({ sort: 'replies' })[0]).toBe(root.id); // the one note with a reply comes first
  });

  it('BOARD-AC26 counts replies, labels and boards', () => {
    expect(replyCounts(all).get(root.id)).toBe(1);
    expect(replyCounts([reply]).size).toBe(0); // the note it answers is not loaded
    expect(labelCounts(all)).toEqual([['attempt', 1], ['strategy', 1]]);
    expect(boardCounts(all)[0]).toEqual(['qed:general', 3]);
  });
});

describe('BOARD-AC26: small display helpers', () => {
  it('BOARD-AC26 says how long ago, and how long is left', () => {
    expect(ago(NOW_S - 5, NOW_S)).toBe('just now');
    expect(ago(NOW_S - 300, NOW_S)).toBe('5 min ago');
    expect(ago(NOW_S - 7200, NOW_S)).toBe('2 h ago');
    expect(ago(NOW_S - 3 * 86400, NOW_S)).toBe('3 d ago');
    expect(ago(NOW_S - 60 * 86400, NOW_S)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(ago(NOW_S + 3600, NOW_S)).toBe('in the future');
    expect(timeLeft(NOW_S + 5400, NOW_S)).toBe('2 h left');
    expect(timeLeft(NOW_S - 1800, NOW_S)).toBe('expired 30 min ago');
  });

  it('BOARD-AC26 gives an account the same colour every time, and spreads accounts over 12', () => {
    expect(colorIndex('ada')).toBe(colorIndex('ada'));
    const seen = new Set(['ada', 'grace', 'hopper', 'turing', 'noether', 'euler', 'gauss', 'lovelace', 'knuth', 'tao', 'erdos', 'godel'].map(colorIndex));
    expect(seen.size).toBeGreaterThan(5);
    for (const c of seen) expect(c).toBeGreaterThanOrEqual(0), expect(c).toBeLessThan(12);
  });
});

describe('BOARD-AC26: conversations and boards', () => {
  const q = note({ id: hex('1'), created_at: NOW_S - 7200, content: 'question', account: 'ada' });
  const a1 = note({ id: hex('2'), created_at: NOW_S - 3600, replyTo: q.id, content: 'answer one', account: 'grace' });
  const a2 = note({ id: hex('3'), created_at: NOW_S - 1800, replyTo: a1.id, content: 'answer to the answer', account: 'ada' });
  const other = note({ id: hex('4'), created_at: NOW_S - 900, content: 'something else', account: 'hopper' });
  const old = note({ id: hex('5'), created_at: NOW_S - 90000, content: 'long ago', account: 'turing' });
  const all = [q, a1, a2, other, old];

  it('BOARD-AC26 groups a note with the notes that answer it, however deep, and orders conversations by their latest note', () => {
    const c = groupConversations(all, all);
    expect(c.map((x) => [x.head.id, x.replies.map((r) => r.id)])).toEqual([[other.id, []], [q.id, [a1.id, a2.id]], [old.id, []]]);
    expect(c[1]).toMatchObject({ size: 3, first: q.created_at, last: a2.created_at });
  });

  it('BOARD-AC26 orders by oldest first or by how much was said when asked', () => {
    expect(groupConversations(all, all, 'old').map((x) => x.head.id)).toEqual([old.id, q.id, other.id]);
    expect(groupConversations(all, all, 'replies')[0].head.id).toBe(q.id);
  });

  it('BOARD-AC26 keeps a reply with its question even when the question did not pass the filters, and starts at the reply', () => {
    const c = groupConversations([a2, a1], all);
    expect(c).toHaveLength(1);
    expect(c[0].head.id).toBe(a1.id);
    expect(c[0].replies.map((r) => r.id)).toEqual([a2.id]);
  });

  it('BOARD-AC26 lists boards for a sidebar: general first, then markets, problems and topics, busiest first, ignoring what is not a board', () => {
    const groups = boardGroups([['qed:topic:b', 3], ['qed:problem:erdos-10', 9], ['qed:general', 4], ['qed:topic:a', 7], ['qed:market:m', null], ['lean', 5], ['qed:problem:erdos-25', 2]]);
    expect(groups.map((g) => g.title)).toEqual(['General', 'Markets', 'Problems', 'Topics']);
    expect(groups[3].boards.map((b: { name: string }) => b.name)).toEqual(['a', 'b']);
    expect(groups[2].boards.map((b: { name: string }) => b.name)).toEqual(['erdos-10', 'erdos-25']);
    expect(groups[1].boards[0]).toEqual({ tag: 'qed:market:m', name: 'm', count: null });
    expect(boardGroups([])).toEqual([]);
  });

  it('BOARD-AC26 reads the two views from the address, and links made when they had other names still work', () => {
    expect(fromHash('#/graph').tab).toBe('graph');
    expect(fromHash('#/relays').tab).toBe('graph');
    expect(fromHash('#/timeline?b=qed%3Ageneral').tab).toBe('graph');
    expect(fromHash('#/list').tab).toBe('list');
    expect(fromHash('').tab).toBe('list');
    expect(fromHash('#/whatever').tab).toBe('list');
    expect(toHash('graph', { ...DEFAULT_FILTERS, relay: 'wss://r.example' })).toBe('#/graph?r=wss%3A%2F%2Fr.example');
  });
});
