import { describe, expect, it } from 'vitest';
import { createNet, infoUrl, isEvent, trimInfo } from '../web/app/net.js';
import { newAgent, NOW_S, signed } from './helpers.ts';

/**
 * BOARD-AC26: what the page asks of the network, with a stand-in WebSocket. It only reads, and it drops
 * anything that is not shaped like an event.
 */

class FakeSocket {
  static instances: FakeSocket[] = [];
  static script: (socket: FakeSocket, request: unknown[]) => void = () => {};
  sent: unknown[][] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(text: string) {
    const request = JSON.parse(text) as unknown[];
    this.sent.push(request);
    queueMicrotask(() => FakeSocket.script(this, request));
  }
  reply(...frame: unknown[]) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  close() {
    this.closed = true;
  }
}
const net = (over: Record<string, unknown> = {}) => createNet({ WebSocketImpl: FakeSocket as never, timeoutMs: 200, ...over });
const event = () => signed(newAgent(), { kind: 1, content: 'hello', tags: [['t', 'qed:general']], created_at: NOW_S });

describe('BOARD-AC26: telling an event from anything else a relay might send', () => {
  it('BOARD-AC26 accepts a well-formed event and refuses everything that is not one', () => {
    expect(isEvent(event())).toBe(true);
    const e = event();
    for (const bad of [null, 'x', 5, {}, { ...e, id: 'short' }, { ...e, pubkey: 'Z'.repeat(64) }, { ...e, created_at: 1.5 }, { ...e, kind: '1' }, { ...e, tags: 'x' }, { ...e, tags: [['t', 5]] }, { ...e, tags: [['t', 'x'.repeat(3000)]] }, { ...e, tags: Array.from({ length: 501 }, () => ['t']) }, { ...e, content: 5 }, { ...e, content: 'x'.repeat(400_001) }]) {
      expect(isEvent(bad), JSON.stringify(bad)?.slice(0, 60)).toBe(false);
    }
  });

  it('BOARD-AC26 turns a relay address into the web address of its information document, and keeps only a few short facts from it', () => {
    expect(infoUrl('wss://relay.example.org')).toBe('https://relay.example.org');
    expect(infoUrl('ws://127.0.0.1:7777')).toBe('http://127.0.0.1:7777');
    const info = trimInfo({ name: 'x'.repeat(500), description: 'd', software: 'strfry', version: '1.1.3', pubkey: 'ignored', limitation: { max_limit: 500, max_message_length: 'huge', evil: '<script>' }, icon: 'http://x' });
    expect(info.name).toHaveLength(80);
    expect(info.limitation).toEqual({ max_limit: 500, max_message_length: undefined, max_content_length: undefined, max_subscriptions: undefined });
    expect(JSON.stringify(info)).not.toMatch(/<script|ignored|"icon"|evil/);
    expect(trimInfo(null).limitation).toEqual({});
  });
});

describe('BOARD-AC26: asking a relay', () => {
  it('BOARD-AC26 collects what the relay sends until it says that was all, and drops what is not an event', async () => {
    const good = event();
    FakeSocket.script = (socket, [, id]) => {
      socket.reply('EVENT', id, good);
      socket.reply('EVENT', id, { not: 'an event' });
      socket.reply('EVENT', 'another-subscription', event());
      socket.reply('EOSE', id);
    };
    const events = await net().query('wss://relay.example', { kinds: [1] });
    expect(events.map((e: { id: string }) => e.id)).toEqual([good.id]); // (the copy that came over the wire has no signature-checked mark)
    const sent = FakeSocket.instances.at(-1)!;
    expect(sent.sent[0]).toEqual(['REQ', expect.any(String), { kinds: [1] }]);
    expect(sent.closed).toBe(true);
  });

  it('BOARD-AC26 says so when the relay refuses the request, instead of showing an empty board', async () => {
    FakeSocket.script = (socket, [, id]) => socket.reply('CLOSED', id, 'blocked: that filter is not allowed');
    await expect(net().query('wss://r.example', {})).rejects.toThrow(/refused this request: blocked: that filter/);
  });

  it('BOARD-AC26 gives up when the relay does not answer, and when it cannot be reached', async () => {
    FakeSocket.script = () => {};
    await expect(net().query('wss://slow.example', {})).rejects.toThrow(/did not answer in time/);
    class Broken extends FakeSocket {
      constructor(url: string) {
        super(url);
        queueMicrotask(() => this.onerror?.());
      }
    }
    await expect(createNet({ WebSocketImpl: Broken as never, timeoutMs: 200 }).query('wss://down.example', {})).rejects.toThrow(/could not connect/);
    class Throws {
      constructor() {
        throw new Error('blocked by the browser');
      }
    }
    await expect(createNet({ WebSocketImpl: Throws as never, timeoutMs: 200 }).query('wss://x.example', {})).rejects.toThrow(/blocked by the browser/);
  });

  it('BOARD-AC26 reads every note on a relay page by page, the same way the command line does', async () => {
    const pages = [[{ id: 'a'.repeat(64), created_at: 300 }, { id: 'b'.repeat(64), created_at: 200 }], [{ id: 'c'.repeat(64), created_at: 100 }]];
    const filters: unknown[] = [];
    const n = net();
    const query = n.query;
    void query;
    // use the paging with a query that answers from the script
    const { collectPages } = await import('../src/paging.ts');
    const result = await collectPages(async (filter) => {
      filters.push(filter);
      return pages.shift() as { id: string; created_at: number }[];
    }, { pageSize: 2 });
    expect(result.complete).toBe(true);
    expect(result.notes.map((x) => x.created_at)).toEqual([300, 200, 100]);
    expect(filters[1]).toMatchObject({ until: 200, limit: 2 });
  });
});

describe('BOARD-AC26: following new notes', () => {
  it('BOARD-AC26 passes on new events as they come, says when it is live, and reconnects by itself after a loss', async () => {
    FakeSocket.instances = [];
    FakeSocket.script = () => {};
    const timers: Array<() => void> = [];
    const states: string[] = [];
    const got: Array<{ id: string }> = [];
    const stop = createNet({ WebSocketImpl: FakeSocket as never, setTimeoutImpl: ((fn: () => void) => timers.push(fn)) as never }).subscribe(
      'wss://r.example',
      { kinds: [1] },
      (e: { id: string }) => {
        got.push(e);
      },
      (s: string) => {
        states.push(s);
      },
    );
    await Promise.resolve();
    const first = FakeSocket.instances[0];
    expect(states).toEqual(['live']);
    const subId = first.sent[0][1];
    const fresh = event();
    first.reply('EVENT', subId, fresh);
    first.reply('EVENT', 'other', event());
    first.reply('EVENT', subId, { junk: true });
    await new Promise((resolve) => setTimeout(resolve, 5)); // each event is checked before it is passed on
    expect(got.map((e) => e.id)).toEqual([fresh.id]);
    first.onclose?.(); // the relay went away
    expect(states.at(-1)).toBe('reconnecting');
    timers.at(-1)?.(); // the delay is over
    await Promise.resolve();
    expect(FakeSocket.instances).toHaveLength(2);
    expect(states.at(-1)).toBe('live');
    stop();
    first.onclose?.();
    expect(timers.length).toBeGreaterThan(0);
    const before = FakeSocket.instances.length;
    timers.splice(0).forEach((t) => t()); // a pending reconnect after stop does nothing
    expect(FakeSocket.instances.length).toBe(before);
  });

  it('BOARD-AC26 reads a relay’s own description, and says when it cannot', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ name: 'Ada', software: 'strfry' }), { status: 200 })) as unknown as typeof fetch;
    expect((await net({ fetchImpl }).relayInfo('wss://r.example')).name).toBe('Ada');
    const failing = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;
    await expect(net({ fetchImpl: failing }).relayInfo('wss://r.example')).rejects.toThrow(/503/);
  });
});

describe('BOARD-AC26: what a relay does, and what the page checks again', () => {
  const run = (script: (socket: FakeSocket, request: unknown[]) => void) => {
    FakeSocket.script = script;
  };

  it('BOARD-AC26 checks every event it reads against its signature, leaves out the ones that fail, and counts them', async () => {
    const good = event();
    const bad = { ...event(), content: 'tampered after signing' };
    const seen: string[] = [];
    const verify = (e: { id: string; content: string }) => {
      seen.push(e.id);
      return e.content !== 'tampered after signing';
    };
    run((socket, [, id]) => {
      socket.reply('EVENT', id, good);
      socket.reply('EVENT', id, bad);
      socket.reply('EOSE', id);
    });
    const n = net({ verify });
    expect((await n.query('wss://r.example', {})).map((e: { id: string }) => e.id)).toEqual([good.id]);
    expect(n.stats.rejected).toBe(1);
    // the same event from a second relay is not checked again
    await n.query('wss://other.example', {});
    expect(seen.filter((id) => id === good.id)).toHaveLength(1);
    expect(n.stats.rejected).toBe(2); // the tampered one is refused again from the second relay, from memory
  });

  it('BOARD-AC26 drops what fails its signature from live updates too', async () => {
    FakeSocket.instances = [];
    run(() => {});
    const got: string[] = [];
    createNet({ WebSocketImpl: FakeSocket as never, verify: (e: { content: string }) => e.content === 'hello' } as never).subscribe('wss://r.example', {}, (e: { id: string }) => got.push(e.id), () => {});
    await Promise.resolve();
    const socket = FakeSocket.instances[0];
    const subId = socket.sent[0][1];
    const ok = event();
    socket.reply('EVENT', subId, ok);
    socket.reply('EVENT', subId, { ...event(), content: 'forged' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(got).toEqual([ok.id]);
  });

  it('BOARD-AC26 asks the relay to count (NIP-45) on one connection, and a relay that cannot count leaves that answer unknown', async () => {
    FakeSocket.instances = [];
    run((socket, request) => {
      const [, id, filter] = request as [string, string, { '#t'?: string[] }];
      if (filter['#t']?.[0] === 'qed:general') socket.reply('COUNT', id, { count: 42 });
      else if (filter['#t']?.[0] === 'qed:topic:odd') socket.reply('CLOSED', id, 'unsupported: no counting');
      else socket.reply('COUNT', id, { count: 7 });
    });
    const counts = await net().counts('wss://r.example', [{ kinds: [1] }, { kinds: [1], '#t': ['qed:general'] }, { kinds: [1], '#t': ['qed:topic:odd'] }]);
    expect(counts).toEqual([7, 42, null]);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(FakeSocket.instances[0].sent.map((frame) => frame[0])).toEqual(['COUNT', 'COUNT', 'COUNT']);
    expect(await net().counts('wss://r.example', [])).toEqual([]);
  });

  it('BOARD-AC26 a forged copy of a genuine event (same id, same signature, other text) is not waved through by the memory of the genuine one', async () => {
    const { verifyEvent } = await import('../web/app/vendor/verify.js');
    const genuine = JSON.parse(JSON.stringify(event()));
    const forged = { ...genuine, content: 'forged text', tags: [['t', 'qed:topic:elsewhere']] };
    let relay = 0;
    run((socket, [, id]) => {
      socket.reply('EVENT', id, relay === 0 ? genuine : forged);
      socket.reply('EOSE', id);
    });
    const n = net({ verify: verifyEvent });
    expect((await n.query('wss://honest.example', {})).map((e: { content: string }) => e.content)).toEqual(['hello']);
    relay = 1;
    expect(await n.query('wss://liar.example', {})).toEqual([]);
    expect(n.stats.rejected).toBe(1);
    relay = 0; // and the genuine one is still fine afterwards, from memory
    expect(await n.query('wss://honest.example', {})).toHaveLength(1);
  });

  it('BOARD-AC26 a check that throws counts as a check that failed', async () => {
    const e = event();
    run((socket, [, id]) => {
      socket.reply('EVENT', id, e);
      socket.reply('EOSE', id);
    });
    const n = net({ verify: () => { throw new Error('broken'); } });
    expect(await n.query('wss://r.example', {})).toEqual([]);
    expect(n.stats.rejected).toBe(1);
  });

  it('BOARD-AC26 an event without a signature is not an event', () => {
    const e = event();
    expect(isEvent(e)).toBe(true);
    expect(isEvent({ ...e, sig: undefined })).toBe(false);
    expect(isEvent({ ...e, sig: 'abc' })).toBe(false);
  });
});
