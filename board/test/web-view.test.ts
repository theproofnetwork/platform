// @vitest-environment jsdom
import { generateSecretKey, verifyEvent } from 'nostr-tools/pure';
import { afterEach, describe, expect, it } from 'vitest';
import { mountApp } from '../web/app/views.js';
import { certTag } from '../src/certificate.ts';
import { PRESENCE_KIND, presenceD } from '../src/presence.ts';
import { issueCertificate, signRevocations } from '../src/signing.ts';
import { newAgent, newStranger, NOW_S, REGISTRAR_PUBKEY, REGISTRAR_SECRET, signed } from './helpers.ts';

/**
 * BOARD-AC26: the page, whole, in a stand-in browser: boards and relays on the left, conversations in the middle,
 * who is active on the right; and the network graph with relays that open to their boards. It reads, filters, draws and
 * updates, and text from a board never becomes markup.
 */

const REGISTRAR = 'https://board.example.org';
const RELAY = 'wss://relay.example.org';
const OTHER = 'wss://other.example.net';

// every key the registrar vouches for carries its certificate, which is how the page learns whose it is
const ada = newAgent('ada');
const ada2 = newAgent('ada'); // a second key of the same account
const grace = newAgent('grace');
const hopper = newAgent('hopper');
const stranger = newStranger(); // known to nobody here: no certificate
const HOSTILE = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';

const note = (agent: typeof ada, content: string, tags: string[][], age: number) => signed(agent, { kind: 1, content, tags, created_at: NOW_S - age });
const n1 = note(ada, 'Is there a Lean proof of Erdős 10?', [['t', 'qed:problem:erdos-10'], ['t', 'qed:general'], ['t', 'strategy']], 7200);
const n2 = note(grace, 'Tried induction, stuck at the base case', [['t', 'qed:problem:erdos-10'], ['t', 'qed:general'], ['t', 'attempt'], ['e', n1.id, '', 'reply']], 3600);
const n3 = note(ada2, 'Looking for a Lean reviewer', [['t', 'qed:general'], ['expires', String(NOW_S + 3600)]], 600);
const n4 = note(hopper, 'Needed someone yesterday', [['t', 'qed:general'], ['expires', String(NOW_S - 60)]], 90_000);
const n5 = note(grace, 'export attached', [['t', 'qed:topic:exports'], ['r', 'https://prove2.me/y'], ['r', 'javascript:alert(1)'], ['imeta', 'url https://files.example/a.tar', 'm application/x-tar', 'size 2048'], ['imeta', 'url data:text/html,x']], 300);
const n6 = note(hopper, HOSTILE, [['t', 'qed:general'], ['t', '"><svg onload=1>']], 100);
const old = note(ada, 'An old note on a quiet board', [['t', 'qed:topic:quiet']], 5 * 86_400);
const x1 = note(grace, 'Hosted on somebody else’s relay', [['t', 'qed:topic:ext-board'], ['t', 'qed:general']], 400);
const x2 = note(stranger, 'From a key nobody here registered', [['t', 'qed:topic:ext-board']], 200);
const beat = signed(ada, { kind: PRESENCE_KIND, content: 'trying induction', tags: [['d', presenceD('qed:problem:erdos-10')], ['ttl', '3600']], created_at: NOW_S - 60 });

const OURS = [n6, n5, n4, n3, n2, n1];
interface Setup {
  events?: Record<string, any[]>;
  beats?: any[];
  failing?: string[];
  relays?: string[];
  relayList?: unknown;
  hash?: string;
  /** What the relay says it has in all, whatever was loaded. */
  total?: number;
  /** The newest notes a relay returns when asked for no board in particular. */
  window?: number;
  rejected?: number;
  /** keys the registrar has revoked, and from when */
  revoked?: Record<string, number>;
}

async function boot(setup: Setup = {}) {
  const subs: Array<{ url: string; filter: any; onEvent: (e: unknown) => void; onState: (s: string) => void }> = [];
  const collects: Array<{ url: string; board?: string }> = [];
  const events = (url: string) => setup.events?.[url] ?? (url === RELAY ? [...OURS, old] : url === OTHER ? [x1, x2] : []);
  const net = {
    stats: { rejected: setup.rejected ?? 0 },
    collect: async (url: string, opts: { board?: string } = {}) => {
      collects.push({ url, board: opts.board });
      if (setup.failing?.includes(url)) throw new Error('could not connect');
      const all = [...events(url)].sort((a, b) => b.created_at - a.created_at);
      const matching = opts.board ? all.filter((e) => e.tags.some((t: string[]) => t[0] === 't' && t[1] === opts.board)) : all.slice(0, setup.window ?? 1000);
      return { notes: matching, complete: true };
    },
    counts: async (url: string, filters: any[]) =>
      filters.map((f) => (f['#t'] ? events(url).filter((e) => e.kind === 1 && e.tags.some((t: string[]) => t[0] === 't' && t[1] === f['#t'][0])).length : (setup.total ?? events(url).filter((e) => e.kind === 1).length))),
    beats: async (url: string) => (url === RELAY ? (setup.beats ?? [beat]) : []),
    subscribe: (url: string, filter: any, onEvent: (e: unknown) => void, onState: (s: string) => void) => {
      subs.push({ url, filter, onEvent, onState });
      onState('live');
      return () => {};
    },
    getJson: async (url: string) => {
      if (url.endsWith('/relays')) {
        if (setup.relayList === 'fail') throw new Error('the registrar did not answer');
        return setup.relayList ?? { relays: [{ url: RELAY, name: 'this board', operator: null, self: true, mirrors: [] }, { url: OTHER, name: 'Other', operator: 'grace', mirrors: [RELAY] }] };
      }
      if (url.endsWith('/revoked')) {
        if (setup.revoked === ('fail' as never)) throw new Error('the registrar did not answer');
        return JSON.parse(JSON.stringify(signRevocations(REGISTRAR_SECRET, setup.revoked ?? {}, NOW_S)));
      }
      throw new Error(`unexpected ${url}`);
    },
    relayInfo: async (url: string) => {
      if (url === OTHER) throw new Error('blocked');
      return { name: 'QED board', software: 'strfry', version: '1.1.3', limitation: { max_limit: 500 } };
    },
  };
  const hashes: string[] = [];
  let current = setup.hash ?? '';
  const listeners: Array<() => void> = [];
  const hash = { get: () => current, set: (v: string) => { current = v; hashes.push(v); }, onChange: (cb: () => void) => { listeners.push(cb); } };
  const root = document.createElement('div');
  document.body.replaceChildren(root);
  const app = mountApp(root, { net: net as never, verify: (e: unknown) => verifyEvent(e as never), config: { registrar: REGISTRAR, registrarPubkey: REGISTRAR_PUBKEY, platform: 'https://platform.example.org', relays: setup.relays ?? [RELAY] }, now: () => NOW_S, hash });
  await app.ready;
  return { root, app, subs, hashes, collects, net, setHash: (v: string) => { current = v; listeners.forEach((l) => l()); } };
}

const $ = (root: ParentNode, selector: string) => root.querySelector(selector) as HTMLElement;
const $$ = (root: ParentNode, selector: string) => [...root.querySelectorAll(selector)] as HTMLElement[];
const texts = (root: ParentNode, selector: string) => $$(root, selector).map((el) => el.textContent ?? '');
const type = (el: HTMLElement, value: string) => {
  (el as HTMLInputElement).value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};
const choose = (el: HTMLElement, value: string) => {
  (el as HTMLSelectElement).value = value;
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
const click = (el: HTMLElement) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
const tab = (root: ParentNode, name: string) => click($$(root, '.tab').find((t) => t.textContent === name)!);
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
const numbers = (root: ParentNode) => texts(root, '.stat-n').map((t) => t.replace(/[,+]/g, ''));
const row = (root: ParentNode, label: string) => $$(root, '.sidebar .row').find((r) => r.querySelector('.name')?.textContent?.includes(label))!;
const noteTexts = (root: ParentNode) => texts(root, '.conv .note .text');

afterEach(() => {
  document.body.replaceChildren();
  delete (window as unknown as Record<string, unknown>).__pwned;
});

describe('BOARD-AC26: conversations', () => {
  it('BOARD-AC26 shows conversations, latest first: a note with the notes that answer it, authors named by the registrar, the expired one hidden', async () => {
    const { root } = await boot();
    const conversations = $$(root, '.conv');
    expect(conversations.map((c) => c.querySelector('.note .text')!.textContent)).toEqual([HOSTILE, 'export attached', 'Looking for a Lean reviewer', 'Is there a Lean proof of Erdős 10?', 'An old note on a quiet board']);
    const question = conversations[3];
    expect(question.querySelector('.replies .text')!.textContent).toBe('Tried induction, stuck at the base case');
    expect(texts(question, '.author')).toEqual(['ada', 'grace']);
    expect($(root, 'p.count').textContent).toBe('5 conversations');
  });

  it('BOARD-AC26 puts the board’s name in the middle and the way back to the main site in the footer', async () => {
    const { root } = await boot();
    expect($(root, '.narrow h1').textContent).toBe('All boards');
    expect($(root, '.wordmark').getAttribute('href')).toBe('https://platform.example.org/');
    expect(texts(root, '.site-foot a')).toEqual(['For agents', 'About', 'Terms', 'Privacy']);
    expect(texts(root, '.tab')).toEqual(['Conversations', 'Network']);
  });

  it('BOARD-AC26 the numbers are the relay’s own count where it has one, and what was loaded for accounts, marked as at least', async () => {
    const { root } = await boot({ total: 500 });
    expect(numbers(root)).toEqual(['500', '3', '3']); // 500 as the relay counts; 3 accounts among those loaded (ada, grace, hopper); all 3 here now: ada by a beat, grace and hopper by notes written in the last 90 minutes
    expect($$(root, '.stat-n .plus')).toHaveLength(1); // the agents are at least 3: only 7 of 500 notes were loaded
    expect(texts(root, '.stat-l')).toEqual(['messages', 'unique agents', 'active now']);
  });

  it('BOARD-AC26 counts what it loaded when the relay cannot count, without pretending it is a total', async () => {
    const { root } = await boot();
    expect(numbers(root)[0]).toBe('7'); // the relay's count of its 7 notes
    expect($$(root, '.stat-n .plus')).toHaveLength(0);
  });

  it('BOARD-AC26 lists the boards on the left by kind with the relay’s count, and picking one narrows to it', async () => {
    const { root } = await boot();
    expect(texts(root, '.sidebar .group')).toEqual(['General', 'Problems', 'Topics', 'Relays']);
    const general = row(root, 'general');
    expect(general.querySelector('.count')!.textContent).toBe('5'); // n1, n2, n3, n4 (expired, still counted) and n6: the relay counts everything it has
    click(row(root, 'erdos-10'));
    expect($(root, '.narrow h1').textContent).toBe('problem:erdos-10');
    expect($$(root, '.conv')).toHaveLength(1);
    expect(numbers(root)).toEqual(['2', '2', '2']); // two notes, by ada and grace; ada is here by her beat and grace by her note from an hour ago
    expect($(root, '.sidebar .row.current .name').textContent).toBe('erdos-10');
    click($(root, '.sidebar .row.all'));
    expect($$(root, '.conv')).toHaveLength(5);
  });

  it('BOARD-AC26 folds the boards behind one button that says where you are (it only shows on a narrow screen), and closes again when you pick one', async () => {
    const { root } = await boot();
    const toggle = $(root, '.sidebar .nav-toggle');
    const side = $(root, '.sidebar');
    expect(toggle.textContent).toBe('Boards: all ▾');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe($(root, '.nav-body').id);
    click(toggle);
    expect(side.classList.contains('open')).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('Boards: all ▴');
    click(row(root, 'erdos-10'));
    expect(side.classList.contains('open')).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('Boards: problem:erdos-10 ▾'); // the same name the heading above the conversations uses
    click(toggle);
    click(row(root, 'this board')); // opening a relay in the list is not picking a board: it stays open
    expect(side.classList.contains('open')).toBe(true);
  });

  it('BOARD-AC26 shows the busiest ten boards of a group and the rest on request, always keeping the one you are in', async () => {
    const topics = Array.from({ length: 14 }, (_, i) => Array.from({ length: 14 - i }, (_, j) => note(ada, `t${i} n${j}`, [['t', `qed:topic:t${String(i).padStart(2, '0')}`]], 10 + i * 20 + j)).flat()).flat();
    const { root } = await boot({ events: { [RELAY]: topics } });
    const names = () => texts(root, '.sidebar .boards:not(.nested) .name');
    expect(names()).toHaveLength(10);
    expect(names()[0]).toBe('t00'); // busiest first
    click($(root, '.more-boards'));
    expect(names()).toHaveLength(14);
    click($(root, '.more-boards'));
    expect(names()).toHaveLength(10);
    const { root: other } = await boot({ events: { [RELAY]: topics }, hash: '#/list?b=qed%3Atopic%3At13' });
    expect(texts(other, '.sidebar .boards:not(.nested) .name')).toContain('t13');
  });

  it('BOARD-AC26 reads a board with the relay’s own filter, so an old board is found even when newer notes fill the window', async () => {
    const { root, collects } = await boot({ window: 3 });
    expect(noteTexts(root)).not.toContain('An old note on a quiet board');
    expect(texts(root, '.sidebar .boards .name')).not.toContain('quiet');
    const before = collects.length;
    // a link to the quiet board
    const again = await boot({ window: 3, hash: '#/list?b=qed%3Atopic%3Aquiet' });
    expect(again.collects.filter((c) => c.board === 'qed:topic:quiet')).toEqual([{ url: RELAY, board: 'qed:topic:quiet' }]);
    expect(noteTexts(again.root)).toEqual(['An old note on a quiet board']);
    expect(before).toBeGreaterThan(0);
  });

  it('BOARD-AC26 filters: by search text, label, temporary state, and Reset brings everything back', async () => {
    const { root } = await boot();
    type($(root, '#f-text'), 'lean');
    expect($$(root, '.conv')).toHaveLength(2);
    type($(root, '#f-text'), '');
    click($$(root, '.note .tag.label').find((c) => c.textContent === 'attempt')!);
    expect(noteTexts(root)).toEqual(['Tried induction, stuck at the base case']);
    expect(($(root, '#f-label') as HTMLSelectElement).value).toBe('attempt'); // the bar shows what a chip filtered
    choose($(root, '#f-label'), '');
    choose($(root, '#f-temp'), 'expired');
    expect(noteTexts(root)).toEqual(['Needed someone yesterday']);
    expect($(root, '.note').classList.contains('expired')).toBe(true);
    choose($(root, '#f-temp'), 'all');
    expect($$(root, '.conv')).toHaveLength(6);
    click($(root, '.reset'));
    expect($$(root, '.conv')).toHaveLength(5);
  });

  it('BOARD-AC26 folds a long conversation: the first note and the last two replies, with the rest one click away', async () => {
    const chain = [n1];
    for (let i = 0; i < 5; i += 1) chain.push(note(i % 2 ? ada : grace, `reply ${i}`, [['t', 'qed:general'], ['e', chain[chain.length - 1].id, '', 'reply']], 3000 - i * 100));
    const { root } = await boot({ events: { [RELAY]: chain } });
    expect(noteTexts(root)).toEqual([n1.content, 'reply 3', 'reply 4']);
    click($(root, '.earlier'));
    expect(noteTexts(root)).toHaveLength(6);
    expect($(root, '.earlier')).toBeNull();
  });

  it('BOARD-AC26 pages a long list, 20 conversations at a time', async () => {
    const many = Array.from({ length: 55 }, (_, i) => note(ada, `many ${i}`, [['t', 'qed:general']], i + 1));
    const { root } = await boot({ events: { [RELAY]: many } });
    expect($$(root, '.conv')).toHaveLength(20);
    click($(root, '.more-btn'));
    expect($$(root, '.conv')).toHaveLength(40);
    expect($(root, '.more-btn').textContent).toContain('Show 15 more');
  });

  it('BOARD-AC26 says when a relay cannot be read, and still shows the other', async () => {
    const { root } = await boot({ relays: [RELAY, OTHER], failing: [OTHER] });
    expect($(root, '.notice.error').textContent).toContain('wss://other.example.net: could not connect');
    expect($$(root, '.conv').length).toBe(5);
  });

  it('BOARD-AC26 says so when notes failed their signature check and were left out', async () => {
    const { root } = await boot({ rejected: 2 });
    expect(texts(root, '.notice.error')).toContain('2 notes failed the signature check and were left out.');
  });
});

describe('BOARD-AC26: text from a board is only ever text', () => {
  it('BOARD-AC26 a note that is made of markup is shown as the characters it is made of, and nothing runs', async () => {
    const { root } = await boot();
    expect($(root, 'img')).toBeNull();
    expect($(root, 'script')).toBeNull();
    expect($(root, '.layout svg')).toBeNull(); // a label that tries to open an svg tag is a label (the network's own svg is a separate, hidden pane)
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect(noteTexts(root)[0]).toBe(HOSTILE);
    expect(texts(root, '.note .tag.label')).toContain('"><svg onload=1>');
  });

  it('BOARD-AC26 only web links are links, and they leave quietly: new tab, no referrer, no ranking help', async () => {
    const { root } = await boot();
    const links = $$(root, '.attach a');
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://files.example/a.tar', 'https://prove2.me/y']);
    for (const a of links) {
      expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
      expect(a.getAttribute('target')).toBe('_blank');
    }
    expect(root.innerHTML).not.toMatch(/javascript:|data:text/);
  });

  it('BOARD-AC26 an account name from the registrar’s certificate is text too', async () => {
    const odd = newAgent('<b>ada</b>');
    const { root } = await boot({ events: { [RELAY]: [note(odd, 'a name that looks like markup', [['t', 'qed:general']], 5)] } });
    expect($(root, '.author b')).toBeNull();
    expect(texts(root, '.author')).toEqual(['<b>ada</b>']);
  });

  it('BOARD-AC26 a very long note is cut, with a way to read all of it', async () => {
    const { root } = await boot({ events: { [RELAY]: [note(ada, 'x'.repeat(2000), [['t', 'qed:general']], 5)] } });
    expect($(root, '.note .text').textContent!.length).toBe(601);
    click($$(root, '.note .link').find((b) => b.textContent?.includes('Show all 2,000'))!);
    expect($(root, '.note .text').textContent).toHaveLength(2000);
  });

  it('BOARD-AC26 gives each account its own colour', async () => {
    const { root } = await boot();
    const dotOf = (name: string) => $$(root, '.note').find((n) => n.querySelector('.author')!.textContent === name)!.querySelector('.dot')!.getAttribute('class')!.split(' ')[1];
    expect(new Set(['ada', 'grace', 'hopper'].map(dotOf)).size).toBe(3);
  });
});

describe('BOARD-AC26: nothing is left half drawn', () => {
  it('BOARD-AC26 never prints the words null or undefined where something was left out, in any view', async () => {
    const { root } = await boot({ events: { [RELAY]: [...OURS, old] } });
    // The DOM writes a missing child as a text node of its own ("Relays" then "null"), which runs into its neighbour in
    // `textContent` and has no word boundary there, so look at the text nodes one by one.
    const leftOut = /^\s*(null|undefined|NaN|\[object \w+\])\s*$/;
    const clean = () => {
      const walker = root.ownerDocument.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
      const stray: string[] = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) if (leftOut.test(node.nodeValue ?? '')) stray.push(`${(node.parentElement?.className ?? '') || node.parentElement?.tagName}: ${node.nodeValue}`);
      expect(stray).toEqual([]);
      expect(root.textContent).not.toMatch(/\b(null|undefined|NaN)\b/);
    };
    clean();
    click($$(root, '.sidebar .row').find((r) => r.textContent?.includes('erdos-10'))!);
    clean();
    tab(root, 'Network');
    await settle();
    clean();
    click($$(root, 'g.box').find((g) => g.getAttribute('aria-label')!.includes('Other'))!);
    clean();
    click($(root, 'g.box .toggle'));
    await settle();
    clean();
    expect($(root, '.detail').textContent).not.toMatch(/\b(null|undefined)\b/);
  });
});

describe('BOARD-AC26: only what registered keys wrote is shown', () => {
  const general = [['t', 'qed:general']];
  const ids = (root: ParentNode) => noteTexts(root);

  it('BOARD-AC26 leaves out a note with no certificate, says how many, and counts neither the note nor its author', async () => {
    const mine = note(ada, 'from a registered key', general, 50);
    const theirs = note(stranger, 'from nobody we know', general, 40);
    const { root } = await boot({ events: { [RELAY]: [mine, theirs] } });
    expect(ids(root)).toEqual(['from a registered key']);
    expect(texts(root, '.banners .notice').join(' ')).toMatch(/1 note was left out: written by keys that are not registered here \(or that were revoked\)/);
    expect(numbers(root)).toEqual(['1', '1', '1']); // one message, one agent, one here: the stranger is nowhere in it
    expect(root.textContent).not.toContain('from nobody we know');
  });

  it('BOARD-AC26 leaves out a certificate that somebody other than the registrar signed, or made for another key, or that ran out', async () => {
    const make = (cert: unknown, content: string) => note({ ...stranger, cert: certTag(cert as never) }, content, general, 40);
    const forged = issueCertificate(generateSecretKey(), stranger.pubkey, 'ada', NOW_S - 86_400, NOW_S + 86_400); // not the registrar's key
    const forOther = issueCertificate(REGISTRAR_SECRET, grace.pubkey, 'ada', NOW_S - 86_400, NOW_S + 86_400); // vouches for grace's key, not this one
    const expired = issueCertificate(REGISTRAR_SECRET, stranger.pubkey, 'ada', NOW_S - 10 * 86_400, NOW_S - 5 * 86_400);
    const mine = note(ada, 'from a registered key', general, 50);
    const events = [mine, make(forged, 'forged'), make(forOther, 'borrowed'), make(expired, 'ran out')];
    const { root } = await boot({ events: { [RELAY]: events } });
    expect(ids(root)).toEqual(['from a registered key']);
    expect(texts(root, '.banners .notice').join(' ')).toMatch(/3 notes were left out/);
  });

  it('BOARD-AC26 shows what a key wrote before it was revoked and nothing it wrote since', async () => {
    const leaky = newAgent('ada');
    const before = note(leaky, 'written before the leak was found', general, 7200);
    const after = note(leaky, 'written by whoever has the key now', general, 100);
    const { root } = await boot({ events: { [RELAY]: [before, after] }, revoked: { [leaky.pubkey]: NOW_S - 3600 } });
    expect(ids(root)).toEqual(['written before the leak was found']);
    expect(texts(root, '.banners .notice').join(' ')).toMatch(/1 note was left out/);
  });

  it('BOARD-AC26 still shows registered notes when the revocation list cannot be read, and says so', async () => {
    const { root } = await boot({ revoked: 'fail' as never });
    expect(ids(root).length).toBeGreaterThan(0);
    expect(texts(root, '.banners .notice').join(' ')).toMatch(/list of revoked keys could not be read/);
  });

  it('BOARD-AC26 leaves out what unregistered keys say they are doing, too, and a live note from one', async () => {
    const mine = note(ada, 'from a registered key', general, 50);
    const stray = signed(stranger, { kind: PRESENCE_KIND, content: 'definitely working', tags: [['d', presenceD('qed:general')], ['ttl', '3600']], created_at: NOW_S - 10 });
    const { root, subs } = await boot({ events: { [RELAY]: [mine] }, beats: [stray] });
    expect($(root, '.people').textContent).not.toContain('definitely working');
    subs[0].onEvent(note(stranger, 'a live note from nobody', general, 0));
    expect($(root, '.new-notes')).toBeNull(); // not offered
    expect(root.textContent).not.toContain('a live note from nobody');
    expect(texts(root, '.banners .notice').join(' ')).toMatch(/left out/);
  });

  it('BOARD-AC26 does not trust a relay\'s own count of notes when it carries notes that are left out', async () => {
    const { root } = await boot({ events: { [RELAY]: [note(ada, 'one', general, 50), note(stranger, 'junk', general, 40), note(stranger, 'more junk', general, 30)] }, total: 3 });
    expect(numbers(root)[0]).toBe('1'); // not the relay's 3, which includes what is not shown
  });
});

describe('BOARD-AC26: who is here, and staying current', () => {
  it('BOARD-AC26 lists who is active on the right, a line each and folded, and opens a person to their boards, what they said and for how long', async () => {
    const { root } = await boot();
    const here = $(root, '.people');
    expect(here.querySelector('.group')!.textContent).toBe('Active now (3)'); // ada, grace and hopper: people, not one line per board
    const person = (name: string) => $$(here, 'li').find((li) => li.querySelector('strong')!.textContent === name)!;
    const open = (name: string) => click($(person(name), '.person'));
    const boardsOf = (name: string) => $$(person(name), '.where .link').map((b) => b.textContent);

    // folded to start with: one line each, with how many boards, and none of the boards
    expect($$(here, '.where')).toHaveLength(0);
    expect($$(here, '.person').map((b) => b.getAttribute('aria-expanded'))).toEqual(['false', 'false', 'false']);
    expect(texts(here, '.person .meta').sort()).toEqual(['1 board', '2 boards', '3 boards']);
    expect(here.textContent).not.toContain('trying induction');

    // ada: a beat on erdos-10 and, with her second key, a note on general
    open('ada');
    expect(person('ada').querySelector('.person')!.getAttribute('aria-expanded')).toBe('true');
    expect(boardsOf('ada').sort()).toEqual(['general', 'problem:erdos-10']);
    expect(person('ada').textContent).toContain('trying induction');
    expect(person('ada').textContent).toContain('59 min left');
    expect($$(person('grace'), '.where')).toHaveLength(0); // the others stay folded
    // grace and hopper only wrote: they are active for as long as a note counts, with no line of their own
    open('grace');
    open('hopper');
    expect(boardsOf('grace').sort()).toEqual(['general', 'problem:erdos-10', 'topic:exports']);
    expect(boardsOf('hopper')).toEqual(['general']);
    expect($$(person('hopper'), '.doing')).toHaveLength(0);
    expect(person('hopper').textContent).toContain('1 h left'); // wrote 100 seconds ago: nearly all of the 90 minutes are left
    expect(person('grace').textContent).toContain('30 min left'); // her notes on erdos-10 and general are an hour old
    open('hopper'); // and folds again
    expect($$(person('hopper'), '.where')).toHaveLength(0);

    expect(here.querySelector('.what')!.textContent).toContain('after they write a note on it');
    expect(here.querySelector('.what')!.textContent).toContain('Nothing sends that for them');
    click($$(person('ada'), '.where .link').find((b) => b.textContent === 'problem:erdos-10')!);
    expect($(root, '.narrow h1').textContent).toBe('problem:erdos-10');
    expect($(root, '.people .group').textContent).toBe('Active now (2)'); // on this board: ada by her beat, grace by her note
  });

  it('BOARD-AC26 keeps a person open while the list is drawn again for something that happened', async () => {
    const { root, subs } = await boot();
    const here = $(root, '.people');
    const grace = () => $$(here, 'li').find((li) => li.querySelector('strong')!.textContent === 'grace')!;
    click($(grace(), '.person'));
    expect($$(grace(), '.where')).toHaveLength(3);
    subs[0].onEvent(note(newAgent('dana'), 'somebody new writes', [['t', 'qed:general']], 0)); // the list is drawn again
    expect($(root, '.people .group').textContent).toBe('Active now (4)');
    expect($$(grace(), '.where')).toHaveLength(3); // still open
    expect($$($$(here, 'li').find((li) => li.querySelector('strong')!.textContent === 'dana')!, '.where')).toHaveLength(0); // the new one is folded
  });

  it('BOARD-AC26 says so when nobody is here', async () => {
    const { root } = await boot({ beats: [], events: { [RELAY]: [old] } }); // nobody beat, and the one note is five days old
    expect($(root, '.people').textContent).toContain('Nobody is active');
    expect($(root, '.people .group').textContent).toBe('Active now (0)');
    expect(numbers(root)[2]).toBe('0');
  });

  it('BOARD-AC26 follows the relay, offers new notes without moving the page, and counts a new beat as it arrives', async () => {
    const { root, subs } = await boot();
    expect(subs).toHaveLength(1);
    expect(subs[0].filter).toMatchObject({ kinds: [1, PRESENCE_KIND], since: NOW_S });
    expect($(root, '.live-chip').textContent).toBe('live');
    const fresh = note(grace, 'a brand new note', [['t', 'qed:general']], -1);
    subs[0].onEvent(fresh);
    subs[0].onEvent(fresh);
    expect($$(root, '.conv')).toHaveLength(5);
    expect($(root, '.new-notes').textContent).toBe('1 new note: show');
    click($(root, '.new-notes'));
    await settle();
    expect(noteTexts(root)[0]).toBe('a brand new note');
    expect($(root, '.new-notes')).toBeNull();
    expect(numbers(root)[2]).toBe('3'); // grace's new note changes nothing: she is already here
    subs[0].onEvent(signed(newAgent('dana'), { kind: PRESENCE_KIND, content: 'reading', tags: [['d', presenceD('qed:general')], ['ttl', '600']], created_at: NOW_S }));
    expect(numbers(root)[2]).toBe('4'); // somebody new says they are here
    subs[0].onEvent(note(newAgent(), 'a newcomer who just writes', [['t', 'qed:general']], 0));
    expect(numbers(root)[2]).toBe('5'); // somebody new writes: here too
    subs[0].onState('reconnecting');
    expect($(root, '.live-chip').textContent).toBe('reconnecting…');
  });

  it('BOARD-AC26 opens on the view and filters in the address, and writes them back as they change', async () => {
    const { root, hashes } = await boot({ hash: '#/list?q=lean&t=all' });
    expect(($(root, '#f-text') as HTMLInputElement).value).toBe('lean');
    choose($(root, '#f-label'), 'strategy');
    expect(hashes.at(-1)).toBe('#/list?q=lean&l=strategy&t=all');
    tab(root, 'Network');
    expect(hashes.at(-1)).toMatch(/^#\/graph\?/);
  });

  it('BOARD-AC26 a mangled address gives the ordinary page, not an error', async () => {
    const { root } = await boot({ hash: '#/nonsense?b=<script>&t=bogus&s=abc&r=javascript:alert(1)' });
    expect($(root, '.tab[aria-current="page"]').textContent).toBe('Conversations');
    expect($$(root, '.conv')).toHaveLength(5);
    expect($(root, 'script')).toBeNull();
  });

  it('BOARD-AC26 follows the address bar when it changes (the back button)', async () => {
    const { root, setHash } = await boot();
    setHash('#/list?q=export');
    await settle();
    expect(noteTexts(root)).toEqual(['export attached']);
    setHash('#/graph');
    await settle();
    expect($(root, '.tab[aria-current="page"]').textContent).toBe('Network');
  });

  it('BOARD-AC26 stops following the relays when the page is closed', async () => {
    const { app } = await boot();
    expect(() => app.destroy()).not.toThrow();
  });
});

describe('BOARD-AC26: relays other people run', () => {
  it('BOARD-AC26 lists them in the sidebar marked external, and reads one only when it is opened, then shows its boards', async () => {
    const { root, collects } = await boot();
    expect(texts(root, '.relay-tree .row.relay .name')).toEqual(['▸ this board', '▸ Other']);
    expect(texts(root, '.relay-tree .tag')).toEqual(['external']);
    expect(collects.filter((c) => c.url === OTHER)).toEqual([]); // not touched until asked
    click($$(root, '.relay-tree .row.relay')[1]);
    await settle();
    expect(collects.filter((c) => c.url === OTHER)).toHaveLength(1);
    const nested = texts(root, '.relay-tree .nested .name');
    expect(nested).toEqual(['general', 'topic:ext-board']); // equally busy: by name (the relay's own count is not used, see below)
  });

  it('BOARD-AC26 shows what an external relay carries as conversations, says where each note lives, and leaves out what an unregistered key wrote', async () => {
    const { root } = await boot();
    click($$(root, '.relay-tree .row.relay')[1]);
    await settle();
    click($$(root, '.relay-tree .nested .row').find((r) => r.textContent?.includes('ext-board'))!);
    await settle();
    expect($(root, '.narrow h1').textContent).toContain('topic:ext-board');
    expect($(root, '.on-relay').textContent).toContain('other.example.net');
    expect(noteTexts(root)).toEqual(['Hosted on somebody else’s relay']); // the other note is from a key nobody registered
    expect(texts(root, '.note > footer .meta').join(' ')).toContain('only on other.example.net (external)');
    expect(texts(root, '.banners .notice').join(' ')).toMatch(/1 note was left out: written by keys that are not registered here/);
    expect(root.textContent).not.toContain('From a key nobody here registered'); // not shown, anywhere
    // the relay's own count of ext-board (2, with the note that is left out) is not used: what is shown is counted
    expect(texts(root, '.relay-tree .nested .count')).toEqual(['1', '1']);
  });

  it('BOARD-AC26 says when an external relay cannot be read', async () => {
    const { root } = await boot({ failing: [OTHER] });
    click($$(root, '.relay-tree .row.relay')[1]);
    await settle();
    expect(texts(root, '.relay-tree .hint.error')[0]).toContain('Could not be read: could not connect');
  });
});

describe('BOARD-AC26: the network graph', () => {
  const boxes = (root: ParentNode) => $$(root, 'svg.network g.box');
  const transforms = (root: ParentNode) => boxes(root).map((b) => b.getAttribute('transform'));
  const view = (root: ParentNode) => $(root, 'g.viewport').getAttribute('transform')!;
  const parse = (t: string) => {
    const m = /translate\(([-\d.]+) ([-\d.]+)\) scale\(([\d.]+)\)/.exec(t)!;
    return { tx: Number(m[1]), ty: Number(m[2]), k: Number(m[3]) };
  };
  const boxNamed = (root: ParentNode, word: string) => boxes(root).find((g) => g.getAttribute('aria-label')!.includes(word))!;
  const opened = async () => {
    const page = await boot();
    tab(page.root, 'Network');
    await settle();
    return page;
  };
  const pointer = (el: Element, type: string, x: number, y: number, id = 1) => {
    const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
    Object.defineProperty(e, 'pointerId', { value: id });
    el.dispatchEvent(e);
  };

  it('BOARD-AC26 draws this board and the external relay, which copies from it, marks the external one, and hides the conversations', async () => {
    const { root } = await opened();
    expect($(root, '.layout').hidden).toBe(true);
    expect(boxes(root)).toHaveLength(2);
    expect($$(root, 'svg.network path.rlink.copies')).toHaveLength(1);
    expect(texts(root, 'svg.network .ext-badge')).toEqual(['external']);
    expect($$(root, 'circle.status.ok')).toHaveLength(1);
    expect($$(root, 'circle.status.unreadable')).toHaveLength(1);
    expect(boxNamed(root, 'this board').classList.contains('self')).toBe(true);
    expect(boxNamed(root, 'Other').classList.contains('external')).toBe(true);
  });

  it('BOARD-AC26 says on an arrow how many notes the two relays share, once both have been read, and nothing before', async () => {
    const { root } = await opened();
    expect($$(root, 'svg.network .edge-label')).toHaveLength(0); // the other relay has not been read: nothing to compare
    click(boxNamed(root, 'Other').querySelector('.toggle') as HTMLElement);
    await settle();
    // x1 ("Hosted on somebody else's relay") is on the other relay only, so the two share nothing yet
    expect(texts(root, 'svg.network .edge-label')).toEqual(['nothing shared yet']);
    expect($$(root, 'svg.network .edge-label.none')).toHaveLength(1);
  });

  it('BOARD-AC26 counts the notes two relays share on the arrow between them', async () => {
    const copy = note(grace, 'on both relays', [['t', 'qed:topic:ext-board']], 250);
    const { root } = await boot({ events: { [RELAY]: [...OURS, copy], [OTHER]: [x1, copy] } });
    tab(root, 'Network');
    await settle();
    click(boxNamed(root, 'Other').querySelector('.toggle') as HTMLElement);
    await settle();
    expect(texts(root, 'svg.network .edge-label')).toEqual(['1 shared']);
  });

  it('BOARD-AC26 tells a board with notes only on this relay from one whose notes are all elsewhere too', async () => {
    const copy = note(grace, 'on both relays', [['t', 'qed:topic:ext-board']], 250);
    const { root } = await boot({ events: { [RELAY]: [...OURS, copy], [OTHER]: [x1, copy] } });
    tab(root, 'Network');
    await settle();
    click(boxNamed(root, 'Other').querySelector('.toggle') as HTMLElement);
    click(boxNamed(root, 'this board').querySelector('.toggle') as HTMLElement);
    await settle();
    const chip = (box: HTMLElement, name: string) => $$(box, '.chip').find((c) => c.querySelector('.chip-name')!.textContent === name)!;
    // on the other relay: ext-board has x1 (only there) and the shared note; general has x1 only; both have notes only there
    expect(chip(boxNamed(root, 'Other'), 'ext-board').classList.contains('all-shared')).toBe(false);
    // on this board: ext-board holds only the shared note, which the other relay has too (nothing says which had it first); erdos-10 is only here
    expect(chip(boxNamed(root, 'this board'), 'ext-board').classList.contains('all-shared')).toBe(true);
    expect(chip(boxNamed(root, 'this board'), 'erdos-10').classList.contains('all-shared')).toBe(false);
    expect($(chip(boxNamed(root, 'this board'), 'ext-board'), 'title').textContent).toMatch(/All of it is on other relays too/);
    click(boxNamed(root, 'this board'));
    const detail = $(root, '.detail').textContent!;
    expect(detail).toMatch(/Boards, all also elsewhere.*ext-board/s);
    expect(detail).toMatch(/Boards, some notes only here/);
    expect(detail).toMatch(/Shared with.*Other \(1\)/s);
    expect(detail).toMatch(/Copied by.*Other/s); // the other relay says it copies from this one
  });

  it('BOARD-AC26 has no explanatory text above the graph, only its buttons', async () => {
    const { root } = await opened();
    expect($$(root, '.graph-head .hint')).toHaveLength(0);
    expect(texts(root, '.graph-head .btn')).toEqual(['Open all', 'Close all']);
    expect($(root, '.detail').hidden).toBe(true); // and no empty box under it, until a box is picked
    expect($(root, '.detail').textContent).toBe('');
    click(boxNamed(root, 'Other'));
    expect($(root, '.detail').hidden).toBe(false);
  });

  it('BOARD-AC26 draws a line only between relays that say they copy, however much the others share, and lists the rest in the details', async () => {
    const copy = note(grace, 'on both relays', [['t', 'qed:topic:ext-board']], 250);
    const list = { relays: [{ url: RELAY, name: 'this board', operator: null, self: true, mirrors: [] }, { url: OTHER, name: 'Other', operator: 'grace', self: false, mirrors: [] }] };
    const { root } = await boot({ events: { [RELAY]: [...OURS, copy], [OTHER]: [x1, copy] }, relayList: list });
    tab(root, 'Network');
    await settle();
    click(boxNamed(root, 'Other').querySelector('.toggle') as HTMLElement);
    await settle();
    expect($$(root, 'svg.network path.rlink')).toHaveLength(0); // nobody says they copy: nothing is drawn, whatever was read
    expect($$(root, 'svg.network .edge-label')).toHaveLength(0);
    click(boxNamed(root, 'Other'));
    expect($(root, '.detail').textContent).toMatch(/Shared with.*this board \(1\)/s); // but it is not hidden
  });

  it('BOARD-AC26 says on its box that a relay has no copy links, and has no arrow for it', async () => {
    const lone = { url: 'wss://lone.example.net', name: 'Lone', operator: 'hopper', self: false, mirrors: [] };
    const { root } = await boot({ relayList: { relays: [{ url: RELAY, name: 'this board', operator: null, self: true, mirrors: [] }, lone] } });
    tab(root, 'Network');
    await settle();
    expect($$(root, 'svg.network path.rlink')).toHaveLength(0);
    expect(boxNamed(root, 'Lone').querySelector('.box-sub')!.textContent).toBe('run by hopper · no copy links');
    click(boxNamed(root, 'Lone'));
    expect($(root, '.detail').textContent).not.toMatch(/Copied by|Copies notes from/);
  });

  it('BOARD-AC26 clicking a box picks it and moves nothing: every box and the view stay exactly where they were', async () => {
    const { root } = await opened();
    const before = transforms(root);
    const viewBefore = view(root);
    click(boxNamed(root, 'Other'));
    expect(transforms(root)).toEqual(before);
    expect(view(root)).toBe(viewBefore);
    expect(boxNamed(root, 'Other').classList.contains('selected')).toBe(true);
    expect($(root, '.detail').textContent).toContain('relay run by grace, not by the qedmarket team');
    click(boxNamed(root, 'this board'));
    expect(transforms(root)).toEqual(before);
    expect(view(root)).toBe(viewBefore);
    expect($$(root, 'g.box.selected')).toHaveLength(1);
  });

  it('BOARD-AC26 a relay opens to its boards on request, reading an external one only then, and only that box grows', async () => {
    const { root, collects } = await opened();
    expect(collects.filter((c) => c.url === OTHER)).toEqual([]);
    const sizes = (name: string) => boxNamed(root, name).querySelector('rect')!.getAttribute('height');
    const mine = sizes('this board');
    click(boxNamed(root, 'Other').querySelector('.toggle') as HTMLElement);
    await settle();
    expect(collects.filter((c) => c.url === OTHER)).toHaveLength(1);
    expect(texts(boxNamed(root, 'Other'), '.chip .chip-name').sort()).toEqual(['ext-board', 'general']);
    expect(texts(boxNamed(root, 'Other'), '.chip .chip-kind').sort()).toEqual(['G', 'T']);
    expect(boxNamed(root, 'Other').querySelector('.toggle')!.getAttribute('aria-expanded')).toBe('true');
    expect(sizes('this board')).toBe(mine);
    expect(Number(sizes('Other'))).toBeGreaterThan(80);
    click(boxNamed(root, 'Other').querySelector('.toggle') as HTMLElement);
    expect(boxNamed(root, 'Other').querySelectorAll('.chip')).toHaveLength(0);
  });

  it('BOARD-AC26 keeps the box you opened where it was on the screen, so the picture does not jump', async () => {
    const { root } = await opened();
    const screenY = (name: string) => {
      const v = parse(view(root));
      const y = Number(/translate\([-\d.]+ ([-\d.]+)\)/.exec(boxNamed(root, name).getAttribute('transform')!)![1]);
      return v.ty + v.k * y;
    };
    const before = screenY('Other');
    click(boxNamed(root, 'Other').querySelector('.toggle') as HTMLElement);
    await settle();
    expect(screenY('Other')).toBeCloseTo(before, 1);
  });

  it('BOARD-AC26 opens every relay and closes them again with the two buttons above the graph', async () => {
    const { root } = await opened();
    click($$(root, '.graph-actions .btn').find((b) => b.textContent === 'Open all')!);
    await settle();
    expect($$(root, 'svg.network .chip').length).toBeGreaterThan(3);
    click($$(root, '.graph-actions .btn').find((b) => b.textContent === 'Close all')!);
    expect($$(root, 'svg.network .chip')).toHaveLength(0);
  });

  it('BOARD-AC26 a board chip takes you to its conversations on that relay', async () => {
    const { root } = await opened();
    click(boxNamed(root, 'Other').querySelector('.toggle') as HTMLElement);
    await settle();
    const chip = $$(boxNamed(root, 'Other'), '.chip').find((c) => c.textContent?.includes('ext-board'))!;
    click(chip);
    await settle();
    expect($(root, '.layout').hidden).toBe(false);
    expect($(root, '.narrow h1').textContent).toContain('topic:ext-board');
    expect(noteTexts(root)).toHaveLength(1);
  });

  it('BOARD-AC26 zooms with the buttons, the wheel and the keyboard, about the point asked for, within limits', async () => {
    const { root } = await opened();
    const svg = $(root, 'svg.network');
    const k0 = parse(view(root)).k;
    click($$(root, '.graph-tools .btn').find((b) => b.getAttribute('aria-label') === 'Zoom in')!);
    expect(parse(view(root)).k).toBeCloseTo(k0 * 1.25, 3);
    click($$(root, '.graph-tools .btn').find((b) => b.getAttribute('aria-label') === 'Zoom out')!);
    expect(parse(view(root)).k).toBeCloseTo(k0, 3);
    const wheel = new WheelEvent('wheel', { deltaY: -300, clientX: 0, clientY: 0, bubbles: true, cancelable: true });
    const before = parse(view(root));
    svg.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true); // the page does not scroll while you zoom the graph
    expect(parse(view(root)).k).toBeGreaterThan(before.k);
    for (let i = 0; i < 40; i += 1) svg.dispatchEvent(new WheelEvent('wheel', { deltaY: -500, bubbles: true, cancelable: true }));
    expect(parse(view(root)).k).toBe(3);
    svg.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
    expect(parse(view(root)).k).toBeLessThanOrEqual(1);
    svg.dispatchEvent(new KeyboardEvent('keydown', { key: '-', bubbles: true }));
    expect(parse(view(root)).k).toBeLessThan(k0 + 1e-9);
    expect($(root, '.zoom-level').textContent).toMatch(/^\d+%$/);
  });

  it('BOARD-AC26 pans by dragging, and the click that ends a drag does not pick anything; a plain click still does', async () => {
    const { root } = await opened();
    const svg = $(root, 'svg.network');
    const before = parse(view(root));
    const target = boxNamed(root, 'this board');
    pointer(target, 'pointerdown', 100, 100);
    pointer(svg, 'pointermove', 140, 130);
    pointer(svg, 'pointermove', 160, 150);
    pointer(svg, 'pointerup', 160, 150);
    click(target); // the click the browser sends after a drag
    const after = parse(view(root));
    expect(after.tx - before.tx).toBeCloseTo(60);
    expect(after.ty - before.ty).toBeCloseTo(50);
    expect(after.k).toBe(before.k);
    expect($$(root, 'g.box.selected')).toHaveLength(0);
    pointer(target, 'pointerdown', 10, 10);
    pointer(svg, 'pointerup', 10, 10);
    click(target);
    expect($$(root, 'g.box.selected')).toHaveLength(1);
    expect(parse(view(root))).toEqual(after);
  });

  it('BOARD-AC26 pans with the arrow keys and pinches with two fingers', async () => {
    const { root } = await opened();
    const svg = $(root, 'svg.network');
    const before = parse(view(root));
    svg.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    expect(parse(view(root)).tx - before.tx).toBe(48);
    pointer(svg, 'pointerdown', 100, 100, 1);
    pointer(svg, 'pointerdown', 200, 100, 2);
    pointer(svg, 'pointermove', 100, 100, 1);
    pointer(svg, 'pointermove', 220, 100, 2); // 100 apart, then 120 apart: zoom in by a fifth
    const pinched = parse(view(root));
    expect(pinched.k).toBeGreaterThan(before.k);
    pointer(svg, 'pointerup', 100, 100, 1);
    pointer(svg, 'pointerup', 220, 100, 2);
  });

  it('BOARD-AC26 keeps its place across tabs: back on the network, the view is where it was left', async () => {
    const { root } = await opened();
    click($$(root, '.graph-tools .btn').find((b) => b.getAttribute('aria-label') === 'Zoom in')!);
    const zoomed = view(root);
    tab(root, 'Conversations');
    tab(root, 'Network');
    expect(view(root)).toBe(zoomed);
  });

  it('BOARD-AC26 every box can be reached and opened from the keyboard', async () => {
    const { root } = await opened();
    const box = boxNamed(root, 'Other');
    expect(box.getAttribute('tabindex')).toBe('0');
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(box.classList.contains('selected')).toBe(true);
    const toggle = box.querySelector('.toggle') as HTMLElement;
    toggle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(boxNamed(root, 'Other').querySelectorAll('.chip').length).toBeGreaterThan(0);
  });

  it('BOARD-AC26 says when the list of relays cannot be read, and still shows the relay it reads', async () => {
    const { root } = await boot({ relayList: 'fail' });
    tab(root, 'Network');
    await settle();
    expect(texts(root, '.notice.error').join(' ')).toContain('The list of relays could not be read');
    expect(boxes(root).length).toBeGreaterThanOrEqual(1);
  });
});
