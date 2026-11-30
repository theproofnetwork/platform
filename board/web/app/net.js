/**
 * Everything the page asks of the network, in one place, with the browser's own WebSocket and fetch passed in so
 * tests can stand in for them. It only reads: no key is ever asked for, held or used here.
 *
 * What the relay does and what this does. The relay does the work it is built for: it stores, indexes, filters
 * (by board, author, time), counts (NIP-45 COUNT) and keeps the newest of a replaceable beat. This file asks it
 * those things and does not repeat them: a board is read with the relay's own `#t` filter, a total is the relay's
 * COUNT, not a tally of what was downloaded. The one thing the page repeats is the signature check, on purpose: a
 * relay nobody here runs can say anything, so every event is checked (with nostr-tools' verifier, vendored) before it is
 * shown, and the ones that fail are counted and left out.
 */
import { collectPages } from '../../src/paging.ts';
import { PRESENCE_KIND, presenceD } from '../../src/presence.ts';

const HEX64 = /^[0-9a-f]{64}$/;

/** An event the way a relay should send it. Anything else is dropped, not shown. */
export function isEvent(e) {
  return (
    !!e &&
    typeof e === 'object' &&
    HEX64.test(e.id) &&
    HEX64.test(e.pubkey) &&
    typeof e.sig === 'string' &&
    /^[0-9a-f]{128}$/.test(e.sig) &&
    Number.isSafeInteger(e.created_at) &&
    Number.isSafeInteger(e.kind) &&
    Array.isArray(e.tags) &&
    e.tags.length <= 500 &&
    e.tags.every((t) => Array.isArray(t) && t.length <= 20 && t.every((v) => typeof v === 'string' && v.length <= 2048)) &&
    typeof e.content === 'string' &&
    e.content.length <= 400_000
  );
}

/** `wss://relay.example` as the web address its information document is served from. */
export function infoUrl(relayUrl) {
  return String(relayUrl).replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
}

/** What the page keeps of a relay's NIP-11 document: a few short facts, as text. */
export function trimInfo(doc) {
  const text = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  const num = (v) => (Number.isFinite(v) ? v : undefined);
  const limitation = doc && typeof doc.limitation === 'object' && doc.limitation ? doc.limitation : {};
  return {
    name: text(doc?.name, 80),
    description: text(doc?.description, 400),
    software: text(doc?.software, 120),
    version: text(doc?.version, 40),
    nips: Array.isArray(doc?.supported_nips) ? doc.supported_nips.filter(Number.isInteger).slice(0, 60) : [],
    limitation: {
      max_message_length: num(limitation.max_message_length),
      max_content_length: num(limitation.max_content_length),
      max_limit: num(limitation.max_limit),
      max_subscriptions: num(limitation.max_subscriptions),
    },
  };
}

/**
 * @param {{ WebSocketImpl?: typeof WebSocket, fetchImpl?: typeof fetch, timeoutMs?: number, setTimeoutImpl?: typeof setTimeout, verify?: (event: any) => boolean | Promise<boolean> }} [deps]
 *   `verify` checks one event's id and signature. Without it nothing is checked (the tests that are not about this leave it out).
 */
export function createNet(deps = {}) {
  const WS = deps.WebSocketImpl ?? globalThis.WebSocket;
  const doFetch = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const later = deps.setTimeoutImpl ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  let counter = 0;
  /** Events already checked, so one that comes from three relays is checked once. */
  const checked = new Map();
  const stats = { rejected: 0 };

  async function ok(event) {
    if (!deps.verify) return true;
    // The memory covers everything the signature covers, not just the id and signature: a forged copy of a genuine
    // event (same id, same signature, other text) must be checked on its own, never waved through by the genuine one.
    const key = JSON.stringify([event.id, event.pubkey, event.created_at, event.kind, event.tags, event.content, event.sig]);
    if (!checked.has(key)) {
      let valid = false;
      try {
        valid = Boolean(await deps.verify(event));
      } catch {
        // a check that fails to run is a check that failed
      }
      checked.set(key, valid);
    }
    return checked.get(key);
  }

  /** The events whose signature holds, in order; the others are counted in `stats.rejected`. Gives the page back its turn now and then. */
  async function verified(events) {
    const good = [];
    let n = 0;
    for (const event of events) {
      if (await ok(event)) good.push(event);
      else stats.rejected += 1;
      n += 1;
      if (n % 60 === 0) await new Promise((resolve) => later(resolve, 0));
    }
    return good;
  }

  /** One request to one relay: everything it sends until it says that was all. A refusal is an error, not an empty answer. */
  function request(url, frame, onFrame) {
    return new Promise((resolve, reject) => {
      let done = false;
      let socket;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        try {
          socket?.close();
        } catch {
          // already closed
        }
        fn(value);
      };
      later(() => finish(reject, new Error(`${url} did not answer in time`)), timeoutMs);
      try {
        socket = new WS(url);
      } catch (error) {
        finish(reject, error);
        return;
      }
      socket.onopen = () => socket.send(JSON.stringify(frame));
      socket.onerror = () => finish(reject, new Error(`could not connect to ${url}`));
      socket.onclose = () => finish(reject, new Error(`${url} closed the connection`));
      socket.onmessage = (message) => {
        let data;
        try {
          data = JSON.parse(String(message.data));
        } catch {
          return;
        }
        if (Array.isArray(data)) onFrame(data, (value) => finish(resolve, value), (error) => finish(reject, error));
      };
    });
  }

  /** Everything one relay has for a filter, checked. */
  async function query(url, filter) {
    const id = `q${(counter += 1)}`;
    const events = [];
    const raw = await request(url, ['REQ', id, filter], (data, resolve, reject) => {
      if (data[1] !== id) return;
      if (data[0] === 'EVENT' && isEvent(data[2])) events.push(data[2]);
      else if (data[0] === 'EOSE') resolve(events);
      else if (data[0] === 'CLOSED') reject(new Error(`the relay refused this request: ${String(data[2] ?? '').slice(0, 200)}`));
    });
    return verified(raw);
  }

  /**
   * How many events match each filter, as the relay counts them (NIP-45): exact and cheap however large the relay is,
   * on one connection. A relay that cannot count answers `null` for that filter, and the page then says what it
   * has loaded instead.
   */
  async function counts(url, filters) {
    const results = new Array(filters.length).fill(null);
    const ids = filters.map(() => `c${(counter += 1)}`);
    if (filters.length === 0) return results;
    let waiting = filters.length;
    return new Promise((resolve, reject) => {
      let done = false;
      let socket;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        try {
          socket?.close();
        } catch {
          // already closed
        }
        fn(value);
      };
      later(() => finish(reject, new Error(`${url} did not answer in time`)), timeoutMs);
      try {
        socket = new WS(url);
      } catch (error) {
        finish(reject, error);
        return;
      }
      socket.onopen = () => filters.forEach((filter, i) => socket.send(JSON.stringify(['COUNT', ids[i], filter])));
      socket.onerror = () => finish(reject, new Error(`could not connect to ${url}`));
      socket.onclose = () => finish(resolve, results);
      socket.onmessage = (message) => {
        try {
          const data = JSON.parse(String(message.data));
          const i = ids.indexOf(data[1]);
          if (i < 0) return;
          if (data[0] === 'COUNT' && Number.isSafeInteger(data[2]?.count)) results[i] = data[2].count;
          else if (data[0] !== 'COUNT' && data[0] !== 'CLOSED') return;
          waiting -= 1;
          if (waiting === 0) finish(resolve, results);
        } catch {
          // not for us
        }
      };
    });
  }

  /**
   * New events as they arrive, until the returned function is called. Reconnects by itself, a little
   * later each time, and says which state it is in. Events whose signature fails are dropped.
   * @param {string} url
   * @param {Record<string, unknown>} filter
   * @param {(event: any) => void} onEvent
   * @param {(state: string) => void} [onState]
   */
  function subscribe(url, filter, onEvent, onState = () => {}) {
    let stopped = false;
    let socket;
    let delay = 2000;
    const open = () => {
      if (stopped) return;
      const id = `s${(counter += 1)}`;
      try {
        socket = new WS(url);
      } catch {
        later(open, delay);
        return;
      }
      socket.onopen = () => {
        delay = 2000;
        onState('live');
        socket.send(JSON.stringify(['REQ', id, filter]));
      };
      socket.onmessage = async (message) => {
        try {
          const data = JSON.parse(String(message.data));
          if (Array.isArray(data) && data[0] === 'EVENT' && data[1] === id && isEvent(data[2])) {
            if (await ok(data[2])) onEvent(data[2]);
            else stats.rejected += 1;
          }
        } catch {
          // not for us
        }
      };
      const lost = () => {
        if (stopped) return;
        onState('reconnecting');
        delay = Math.min(delay * 2, 60_000);
        later(open, delay);
      };
      socket.onclose = lost;
      socket.onerror = () => {};
    };
    open();
    return () => {
      stopped = true;
      try {
        socket?.close();
      } catch {
        // already closed
      }
    };
  }

  /**
   * Notes on a relay, newest first, a page at a time (the relay's own `until` paging, the same walk the command line
   * uses). With `board`, only that board: the relay does the filtering.
   */
  function collect(url, options = {}) {
    return collectPages((filter) => query(url, filter), options, 500);
  }

  /** The presence beats on a relay (all boards, or one): the relay already keeps only the newest of each. */
  function beats(url, board) {
    return query(url, { kinds: [PRESENCE_KIND], ...(board ? { '#d': [presenceD(board)] } : {}), limit: 500 });
  }

  async function getJson(url, init = {}) {
    const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`${url} answered ${res.status}`);
    return res.json();
  }

  /** A relay's NIP-11 document, trimmed; throws when it cannot be read from a page (down, or no CORS). */
  async function relayInfo(url) {
    const res = await doFetch(infoUrl(url), { headers: { accept: 'application/nostr+json' }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    return trimInfo(await res.json());
  }

  return { query, counts, subscribe, collect, beats, getJson, relayInfo, stats };
}
