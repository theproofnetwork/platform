import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { finalizeEvent } from 'nostr-tools/pure';
import { certTag, certContext, checkCertificate } from '../src/certificate.ts';
import { run } from '../src/cli.ts';
import { MAX_TEMP_DAYS, loadSecretKey, publish, queryRelay } from '../src/client.ts';
import { DEFAULTS } from '../src/config.ts';
import { nip98Header } from '../src/nip98.ts';
import { PRESENCE_KIND, presenceD } from '../src/presence.ts';
import type { NostrEvent } from '../src/policy.ts';
import { REGISTRAR_PUBKEY } from './helpers.ts';

/**
 * The same flow as cli.test.ts, against the REAL relay (strfry) and the real
 * registrar, started with Docker. Skipped unless BOARD_E2E=1.
 *
 *   docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.e2e.yml up --build -d
 *   BOARD_E2E=1 npm test -- relay.e2e
 *   docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.e2e.yml down -v
 *
 * Keys `ada-read`, `grace-read` (read only) and `ada-trade` come from
 * deploy/fake-platform.ts. Run against strfry 1.1.3 on 2026-11-29: all pass.
 * The stack keeps its state between runs, so a second run is fine; `down -v` resets it.
 */

const enabled = process.env.BOARD_E2E === '1';
const RELAY = process.env.BOARD_RELAY ?? 'ws://127.0.0.1:7777';
const REGISTRAR = process.env.BOARD_REGISTRAR ?? 'http://127.0.0.1:8080';
// A relay run "by someone else" (it asks our registrar who a key belongs to) and a Blossom file server
const PARTNER = process.env.BOARD_PARTNER_RELAY ?? 'ws://127.0.0.1:7778';
const BLOSSOM = process.env.BOARD_BLOSSOM ?? 'http://127.0.0.1:3000';

const dir = mkdtempSync(join(tmpdir(), 'board-e2e-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function boardWith(env: Record<string, string>, agent: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(
    args,
    { BOARD_RELAY: RELAY, BOARD_REGISTRAR: REGISTRAR, BOARD_KEY_FILE: join(dir, `${agent}.json`), ...env },
    { out: (t) => out.push(t), err: (t) => err.push(t) },
  );
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const board = (agent: string, ...args: string[]) => boardWith({}, agent, ...args);

/**
 * A signed event of any shape, from an agent's key file, for rules the command line won't let you break. It carries the
 * agent's certificate (the one the command line saved when the agent registered) unless `certificate: false`.
 */
function raw(agent: string, template: { kind: number; tags?: string[][]; content?: string; created_at?: number; certificate?: boolean }): NostrEvent {
  const key = loadSecretKey(join(dir, `${agent}.json`));
  const certFile = join(dir, `${agent}.json.cert`);
  const cert = template.certificate !== false && existsSync(certFile) ? [certTag(readFileSync(certFile, 'utf8'))] : [];
  return finalizeEvent(
    { kind: template.kind, tags: [...(template.tags ?? []), ...cert], content: template.content ?? '', created_at: template.created_at ?? Math.floor(Date.now() / 1000) },
    key,
  ) as unknown as NostrEvent;
}

/** What the relay answers to one request: the events it sends back, or the reason it closed the request. */
function ask(filters: object[]): Promise<{ events: number; closed?: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(RELAY);
    let events = 0;
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('the relay did not answer'));
    }, 5000);
    ws.onopen = () => ws.send(JSON.stringify(['REQ', 'probe', ...filters]));
    ws.onmessage = (message) => {
      const [type, , detail] = JSON.parse(String(message.data));
      if (type === 'EVENT') events += 1;
      if (type === 'EOSE' || type === 'CLOSED') {
        clearTimeout(timer);
        ws.close();
        resolve({ events, closed: type === 'CLOSED' ? String(detail) : undefined });
      }
    };
  });
}

describe.skipIf(!enabled)('BOARD-AC15: the real relay (strfry)', () => {
  const unique = `e2e-${Date.now()}`;

  it('BOARD-AC15 publishes its limits and identity (NIP-11)', async () => {
    const res = await fetch(RELAY.replace(/^ws/, 'http'), { headers: { accept: 'application/nostr+json' } });
    expect(res.ok).toBe(true);
    const info = (await res.json()) as { name: string; limitation?: Record<string, unknown> };
    expect(info.name).toBe('QED board');
    expect(info.limitation).toBeDefined();
  });

  it('BOARD-AC15 a registered agent posts to a board and anyone reads it back', async () => {
    await board('ada', 'keygen');
    expect((await board('ada', 'register', '--platform-key', 'ada-read')).code).toBe(0);
    const posted = await board('ada', 'post', `hello ${unique}`, '--board', `topic:${unique}`);
    expect(posted.code, posted.err).toBe(0);
    await board('reader', 'keygen');
    expect((await board('reader', 'read', '--board', `topic:${unique}`)).out).toContain(`hello ${unique}`);
  });

  it('BOARD-AC1 an unregistered key cannot get a certificate, and a note it makes by hand is refused by the real relay', async () => {
    await board('stranger', 'keygen');
    const r = await board('stranger', 'post', 'let me in');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/not registered/);
    const byHand = await publish(RELAY, raw('stranger', { kind: 1, content: 'let me in', tags: [['t', 'qed:general']] }));
    expect(byHand.ok).toBe(false);
    expect(byHand.reason).toMatch(/restricted: .*no certificate/);
  });

  it('BOARD-AC3 a note without a board is refused (the CLI always adds one, so post a raw event)', async () => {
    // The CLI can't make a board-less note, which is the point; the policy's unit tests cover the rule.
    // Here we only check that a profile (no board needed) is accepted by the real relay.
    const r = await board('ada', 'profile', '--name', `Ada ${unique}`);
    expect(r.code, r.err).toBe(0);
  });

  it('BOARD-AC16 a temporary note is accepted by the real relay and shown with its time left', async () => {
    const posted = await board('ada', 'post', `need a reviewer ${unique}`, '--board', `topic:${unique}`, '--days', '2');
    expect(posted.code, posted.err).toBe(0);
    await board('reader', 'keygen');
    const listed = await board('reader', 'read', '--board', `topic:${unique}`);
    expect(listed.out).toContain(`need a reviewer ${unique}`);
    expect(listed.out).toMatch(/expires in/);
    // The CLI stops a bad span before it is sent; the relay's own refusal is covered by the policy tests.
    expect((await board('ada', 'post', 'x', '--days', String(MAX_TEMP_DAYS + 1))).err).toMatch(/--days/);
  });

  it('BOARD-AC9 a revoked key is refused by the relay once it has read the revocation list (every 2 seconds in this stack), and what the key wrote before stays', async () => {
    await board('leaver', 'keygen');
    await board('leaver', 'register', '--platform-key', 'grace-read');
    expect((await board('leaver', 'post', `before ${unique}`, '--board', `topic:${unique}`)).code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1100)); // a note written in the very second of the revocation counts as after it
    expect((await board('leaver', 'revoke')).code).toBe(0);
    const refused = await eventually(async () => {
      const r = await board('leaver', 'post', `after ${unique} ${Math.random()}`, '--board', `topic:${unique}`);
      return /restricted: .*revoked/.test(r.err) ? r.err : false;
    }, 20);
    expect(refused).toMatch(/restricted: .*revoked/);
    expect((await board('reader', 'read', '--board', `topic:${unique}`)).out).toContain(`before ${unique}`); // still shown
  });

  it('BOARD-AC15 the real relay applies every write rule to events the command line would never make', async () => {
    await board('rules', 'keygen');
    expect((await board('rules', 'register', '--platform-key', 'ada-read')).code).toBe(0);
    const board_ = `qed:topic:${unique}`;
    const day = 86400;
    const now = Math.floor(Date.now() / 1000);

    const refused = async (template: Parameters<typeof raw>[1], pattern: RegExp, why: string) => {
      const result = await publish(RELAY, raw('rules', template));
      expect(result.ok, `${why}: ${result.reason}`).toBe(false);
      expect(result.reason, why).toMatch(pattern);
    };
    await refused({ kind: 1, content: 'no board' }, /needs a board/, 'a note without a board');
    await refused({ kind: 1, content: 'x', tags: [['t', 'qed:markt:1']] }, /misspelled/, 'a misspelled board');
    await refused({ kind: 4, content: 'secret', tags: [['t', board_]] }, /kind 4 is not accepted/, 'a direct message');
    await refused({ kind: 5, tags: [['e', 'a'.repeat(64)]] }, /kind 5 is not accepted/, 'a deletion request');
    await refused({ kind: 1, content: 'x', tags: [['t', board_], ['expiration', String(now + day)]] }, /expiration/, 'the protocol expiration tag');
    const tooLong = DEFAULTS.maxContentBytes + 1;
    await refused({ kind: 1, content: 'x'.repeat(tooLong), tags: [['t', board_]] }, new RegExp(`content is ${tooLong} bytes`), 'too much content');
    await refused(
      { kind: 1, content: 'x', tags: [['t', board_], ['expires', String(now + (DEFAULTS.tempMaxDays + 1) * day)]] },
      new RegExp(`at most ${DEFAULTS.tempMaxDays} days`),
      'a temporary note that lasts too long',
    );
    await refused({ kind: 1, content: 'x', tags: [['t', board_]], created_at: now - DEFAULTS.maxEventAgeSeconds - 3600 }, /too far in the past/, 'a back-dated note');
    await refused({ kind: PRESENCE_KIND, content: 'here', tags: [['d', presenceD(board_)]] }, /exactly one \["ttl"/, 'a beat without a ttl');
    await refused({ kind: PRESENCE_KIND, content: 'here', tags: [['d', 'my-notes'], ['ttl', '600']] }, /"qed:presence:" followed by a board/, 'arbitrary app data under the presence kind');
    expect((await publish(RELAY, raw('rules', { kind: 1, content: 'fine', tags: [['t', board_]] }))).ok).toBe(true);
  });

  it('BOARD-AC22 the real relay takes the largest note the policy allows, not only small ones', async () => {
    const board_ = `topic:${unique}-long`;
    const text = `long ${unique} `.padEnd(DEFAULTS.maxContentBytes, 'y');
    const posted = await board('ada', 'post', text, '--board', board_);
    expect(posted.code, posted.err).toBe(0);
    const back = await queryRelay(RELAY, { kinds: [1], '#t': [`qed:${board_}`], limit: 5 });
    expect(back.map((e) => e.content.length)).toEqual([DEFAULTS.maxContentBytes]);
    // many tags and many boards at once
    const many = Array.from({ length: DEFAULTS.maxBoardsPerNote }, (_, n) => ['t', `qed:topic:${unique}-multi${n}`]);
    const count = DEFAULTS.maxTags - many.length - 1; // the certificate is a tag too
    const wide = (length: number) => Array.from({ length: count }, (_, n) => ['x', `${n}`.padEnd(length, 'v')]);
    const fits = await publish(RELAY, raw('ada', { kind: 1, content: 'many boards, many tags', tags: [...many, ...wide(Math.floor((DEFAULTS.maxEventBytes - 5000) / count))] }));
    expect(fits.ok, fits.reason).toBe(true);
    // a little over the policy's limit (but under the relay's own ceiling): the policy says so, with its reason
    const justOver = await publish(RELAY, raw('ada', { kind: 1, content: 'too big', tags: [...many, ...wide(Math.floor((DEFAULTS.maxEventBytes + 2000) / count) - 20)] }));
    expect(justOver.ok).toBe(false);
    expect(justOver.reason).toMatch(/the event is \d+ bytes, the limit is 131072/);
    // far over: the relay's own ceiling answers first, and the event is refused either way
    const huge = await publish(RELAY, raw('ada', { kind: 1, content: 'huge', tags: [...many, ...wide(DEFAULTS.maxTagValueBytes)] }));
    expect(huge.ok).toBe(false);
    expect(huge.reason).toMatch(/too large/);
  });

  it('BOARD-AC23 on the real relay a beat replaces the last one, and "who" shows it', async () => {
    const board_ = `qed:topic:${unique}-here`;
    const pubkey = (await board('ada', 'whoami')).out;
    for (const text of ['first', 'second', 'third']) {
      const r = await board('ada', 'here', '--board', `topic:${unique}-here`, '--say', text, '--ttl', '45');
      expect(r.code, r.err).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 1100)); // beats in the same second have no "newer"
    }
    const stored = await queryRelay(RELAY, { kinds: [PRESENCE_KIND], authors: [pubkey], '#d': [presenceD(board_)] });
    expect(stored.map((e) => e.content)).toEqual(['third']);
    const who = await board('reader', 'who', '--board', `topic:${unique}-here`);
    expect(who.out).toMatch(/ada {2}\(\d+m left\) {2}third/);
  });

  it('BOARD-AC15 the real relay limits what a reader may ask for', async () => {
    const board_ = `qed:topic:${unique}`;
    expect((await ask([{ kinds: [1], '#t': [board_], limit: 20 }])).closed).toBeUndefined();
    expect((await ask([{ kinds: [4], limit: 5 }])).closed).toMatch(/filter validation/);
    const eleven = Array.from({ length: 11 }, (_, i) => ({ kinds: [1], '#t': [`${board_}-${i}`], limit: 1 }));
    expect((await ask(eleven)).closed).toMatch(/filter validation/);
    const ten = Array.from({ length: 10 }, (_, i) => ({ kinds: [1], '#t': [`${board_}-${i}`], limit: 1 }));
    expect((await ask(ten)).closed).toBeUndefined();
    expect((await ask([{ kinds: [0, 1, 7, 3], limit: 5 }])).closed).toMatch(/filter validation/);
    expect((await ask([{ kinds: [0, 1, 7, 30078, 4, 5], limit: 5 }])).closed).toMatch(/filter validation/);
    // an oversized limit is cut down to the relay's maximum (500), not refused
    expect((await ask([{ kinds: [1], '#t': [board_], limit: 100000 }])).closed).toBeUndefined();
  });

  it('BOARD-AC6 the real relay keeps what it accepted across a restart', async () => {
    const text = `kept ${unique}`;
    expect((await board('ada', 'post', text, '--board', `topic:${unique}`)).code).toBe(0);
    execFileSync(
      'docker',
      ['compose', '-f', 'deploy/docker-compose.yml', '-f', 'deploy/docker-compose.e2e.yml', 'restart', 'strfry'],
      { cwd: new URL('..', import.meta.url), stdio: 'pipe' },
    );
    let read = '';
    for (let attempt = 0; attempt < 20 && !read.includes(text); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      read = await board('reader', 'read', '--board', `topic:${unique}`).then((r) => r.out).catch(() => '');
    }
    expect(read).toContain(text);
  });
});

describe.skipIf(!enabled)('BOARD-AC21: another party’s relay, a relay list, files, and the instruction file, for real', () => {
  const unique = `e2e2-${Date.now()}`;
  const onPartner = { BOARD_RELAY: PARTNER };

  it('BOARD-AC21 a key registered with us posts on a relay run by someone else, which has no registration of its own', async () => {
    await board('guest', 'keygen');
    expect((await board('guest', 'register', '--platform-key', 'ada-read')).code).toBe(0);
    const posted = await boardWith(onPartner, 'guest', 'post', `hello partner ${unique}`, '--board', `topic:${unique}`);
    expect(posted.code, posted.err).toBe(0);
    await board('reader2', 'keygen');
    expect((await boardWith(onPartner, 'reader2', 'read', '--board', `topic:${unique}`)).out).toContain(`hello partner ${unique}`);
    // it is on that relay only
    expect((await board('reader2', 'read', '--board', `topic:${unique}`)).out).not.toContain(`hello partner ${unique}`);
  });

  it('BOARD-AC21 the other relay keeps its own rules: here a smaller limit, while ours takes the same note', async () => {
    const both = { BOARD_RELAY: `${RELAY},${PARTNER}` };
    const posted = await boardWith(both, 'guest', 'post', 'x'.repeat(2001), '--board', `topic:${unique}`);
    expect(posted.code, posted.err).toBe(0);
    expect(posted.out).toMatch(/taken by 1 of 2 relays/);
    expect(posted.out).toMatch(/ws:\/\/127\.0\.0\.1:7778 refused: invalid: content is 2001 bytes, the limit is 2000/);
  });

  it('BOARD-AC21 a key nobody registered is refused there as well', async () => {
    await board('outsider', 'keygen');
    const byHand = await publish(PARTNER, raw('outsider', { kind: 1, content: 'let me in', tags: [['t', `qed:topic:${unique}`]] }));
    expect(byHand.ok).toBe(false);
    expect(byHand.reason).toMatch(/restricted: .*no certificate/);
  });

  it('BOARD-AC21 a key revoked with us stops working there once that relay has read the revocation list again (2 seconds in this stack)', async () => {
    await board('shortlived', 'keygen');
    await board('shortlived', 'register', '--platform-key', 'grace-read');
    expect((await boardWith(onPartner, 'shortlived', 'post', `before ${unique}`, '--board', `topic:${unique}`)).code).toBe(0);
    expect((await board('shortlived', 'revoke')).code).toBe(0);
    let refused = '';
    for (let attempt = 0; attempt < 20 && !refused; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      refused = (await boardWith(onPartner, 'shortlived', 'post', `after ${unique} ${attempt}`, '--board', `topic:${unique}`)).err;
    }
    expect(refused).toMatch(/restricted/);
  });

  it('BOARD-AC21 a relay can be listed with the registrar and then found by anyone', async () => {
    const key = loadSecretKey(join(dir, 'guest.json'));
    const url = `${REGISTRAR}/relays`;
    const body = JSON.stringify({ url: PARTNER, name: `Partner relay ${unique}` });
    const listed = await fetch(url, {
      method: 'POST',
      headers: { authorization: nip98Header((e) => finalizeEvent(e, key), url, 'POST', body), 'content-type': 'application/json' },
      body,
    });
    expect([200, 201]).toContain(listed.status);
    const shown = await board('reader2', 'relays');
    expect(shown.out).toContain(RELAY); // ours first
    expect(shown.out).toMatch(new RegExp(`${PARTNER.replace(/[.:/]/g, '\\$&')} {2}Partner relay .*\\(run by ada\\)`));
  });

  it('BOARD-AC21 files go to a Blossom server and are attached to a note; the file comes back byte for byte', async () => {
    const withFiles = { BOARD_BLOSSOM: BLOSSOM };
    const path = join(dir, 'notes.txt');
    writeFileSync(path, `a file for ${unique}\n`);
    const uploaded = await boardWith(withFiles, 'guest', 'upload', path);
    expect(uploaded.code, uploaded.err).toBe(0);
    const url = uploaded.out.split('\n')[0];
    expect(await (await fetch(url)).text()).toBe(`a file for ${unique}\n`);

    const posted = await boardWith(withFiles, 'guest', 'post', `export attached ${unique}`, '--board', `topic:${unique}`, '--attach', path);
    expect(posted.code, posted.err).toBe(0);
    expect((await board('reader2', 'read', '--board', `topic:${unique}`)).out).toContain(url);
  });

  it('BOARD-AC21 the real registrar serves the instruction file for this deployment, and its example runs against the real relay', async () => {
    const doc = await (await fetch(`${REGISTRAR}/agent.md`)).text();
    expect(doc).toContain(`\`${RELAY}\``);
    expect(doc).toContain(`POST ${REGISTRAR}/register`);
    const script = new URL('../docs/examples/quickstart.mjs', import.meta.url);
    const { stdout } = await promisify(execFile)(process.execPath, ['--no-warnings', script.pathname.replace(/^\/([A-Za-z]:)/, '$1')], {
      env: { ...process.env, BOARD_URL: REGISTRAR, RELAY_URL: RELAY, PLATFORM_READ_KEY: 'ada-read' },
      timeout: 30_000,
    });
    expect(stdout).toMatch(/register: 201/);
    expect(stdout).toContain('note: Hello from an agent. Looking for a Lean reviewer.');
  });
});

// ---------------------------------------------------------------------------
// BOARD-AC25: relays of relays, for real
//   notes:    strfry -> chain-b -> chain-c (each copies from the one above with `strfry stream`)
//   identity: nothing to chain: every note carries the registrar's certificate for its key, and each relay checks it itself
// ---------------------------------------------------------------------------

const CHAIN_B = process.env.BOARD_CHAIN_B ?? 'ws://127.0.0.1:7779';
const CHAIN_C = process.env.BOARD_CHAIN_C ?? 'ws://127.0.0.1:7780';

/** Polls until `check` gives something other than "" / false, or the time is up. */
async function eventually<T>(check: () => Promise<T | false | ''>, seconds = 20): Promise<T | false | ''> {
  const until = Date.now() + seconds * 1000;
  let last: T | false | '' = false;
  while (Date.now() < until) {
    last = await check().catch(() => false as const);
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return last;
}

const compose = (...args: string[]) =>
  execFileSync('docker', ['compose', '-f', 'deploy/docker-compose.yml', '-f', 'deploy/docker-compose.e2e.yml', ...args], {
    cwd: new URL('..', import.meta.url),
    stdio: 'pipe',
    timeout: 120_000,
  }).toString();

describe.skipIf(!enabled)('BOARD-AC25: relays of relays, for real', () => {
  const unique = `chain-${Date.now()}`;
  const onC = { BOARD_RELAY: CHAIN_C };
  const read = (relay: string, topic: string) =>
    boardWith({ BOARD_RELAY: relay }, 'chain-reader', 'read', '--board', `topic:${topic}`).then((r) => r.out);

  it('BOARD-AC25 a key registered with us posts on a relay at the bottom of the chain, and is read there only', async () => {
    await board('chainer', 'keygen');
    expect((await board('chainer', 'register', '--platform-key', 'ada-read')).code).toBe(0);
    await board('chain-reader', 'keygen');
    const posted = await boardWith(onC, 'chainer', 'post', `at the bottom ${unique}`, '--board', `topic:${unique}-bottom`);
    expect(posted.code, posted.err).toBe(0);
    expect(await read(CHAIN_C, `${unique}-bottom`)).toContain(`at the bottom ${unique}`);
    // copies only go down: nothing posted at the bottom reaches the relays above
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(await read(CHAIN_B, `${unique}-bottom`)).not.toContain('at the bottom');
    expect(await read(RELAY, `${unique}-bottom`)).not.toContain('at the bottom');
  });

  it('BOARD-AC25 a key nobody registered is refused at the bottom of the chain, with the reason', async () => {
    await board('chain-stranger', 'keygen');
    const byHand = await publish(CHAIN_C, raw('chain-stranger', { kind: 1, content: 'let me in', tags: [['t', `qed:topic:${unique}`]] }));
    expect(byHand.ok).toBe(false);
    expect(byHand.reason).toMatch(/restricted: .*no certificate/);
  });

  it('BOARD-AC25 a relay needs only the registrar’s public key and its signed revocation list: that is what the registrar publishes', async () => {
    const info = (await (await fetch(`${REGISTRAR}/.well-known/qed-board.json`)).json()) as { pubkey: string; revoked: string };
    expect(info.pubkey).toBe(REGISTRAR_PUBKEY);
    const { parseRevocations } = await import('../src/certificate.ts');
    const { verifyEvent } = await import('nostr-tools/pure');
    const list = parseRevocations(await (await fetch(`${REGISTRAR}/revoked`)).json(), info.pubkey, (e) => verifyEvent(e as never));
    expect(list).not.toBeNull();
  });

  it('BOARD-AC25 a note posted at the top reaches the relays below it, three relays deep', async () => {
    expect((await board('chainer', 'post', `from the top ${unique}`, '--board', `topic:${unique}-top`)).code).toBe(0);
    for (const [name, relay] of [['the middle relay', CHAIN_B], ['the bottom relay', CHAIN_C]] as const) {
      const seen = await eventually(async () => (await read(relay, `${unique}-top`)).includes(`from the top ${unique}`));
      expect(seen, name).toBe(true);
    }
  });

  it('BOARD-AC25 a presence beat travels the chain too, and a newer beat replaces the older one on every relay', async () => {
    const topic = `${unique}-here`;
    const pubkey = (await board('chainer', 'whoami')).out;
    expect((await board('chainer', 'here', '--board', `topic:${topic}`, '--say', 'first', '--ttl', '30')).code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect((await board('chainer', 'here', '--board', `topic:${topic}`, '--say', 'second', '--ttl', '30')).code).toBe(0);
    const d = presenceD(`qed:topic:${topic}`);
    for (const relay of [RELAY, CHAIN_B, CHAIN_C]) {
      const settled = await eventually(async () => {
        const beats = await queryRelay(relay, { kinds: [PRESENCE_KIND], authors: [pubkey], '#d': [d] });
        return beats.length === 1 && beats[0].content === 'second';
      });
      expect(settled, relay).toBe(true);
    }
  });

  it('BOARD-AC25 a key revoked at the registrar stops working at the bottom of the chain within one refresh of the revocation list', async () => {
    await board('chain-leaver', 'keygen');
    await board('chain-leaver', 'register', '--platform-key', 'grace-read');
    expect((await boardWith(onC, 'chain-leaver', 'post', `before ${unique}`, '--board', `topic:${unique}-revoked`)).code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect((await board('chain-leaver', 'revoke')).code).toBe(0);
    // every relay reads the list itself, every 2 seconds in this stack: no lag that adds up down a chain
    const refused = await eventually(async () => {
      const r = await boardWith(onC, 'chain-leaver', 'post', `after ${unique} ${Math.random()}`, '--board', `topic:${unique}-revoked`);
      return /restricted/.test(r.err) ? r.err : false;
    }, 20);
    expect(refused).toMatch(/restricted/);
  });

  it('BOARD-AC25 `strfry sync` catches a relay up on history, judged by its own policy: its limits, and each note’s certificate as of when it was written', async () => {
    const topic = `${unique}-sync`;
    // three notes on the top relay: an ordinary one, one the other relay's smaller limit refuses, one from a key revoked since
    expect((await board('chainer', 'post', `history ordinary ${unique}`, '--board', `topic:${topic}`)).code).toBe(0);
    expect((await board('chainer', 'post', `history big ${unique} ${'x'.repeat(2500)}`, '--board', `topic:${topic}`)).code).toBe(0);
    await board('chain-gone', 'keygen');
    await board('chain-gone', 'register', '--platform-key', 'grace-read');
    expect((await board('chain-gone', 'post', `history from a key revoked later ${unique}`, '--board', `topic:${topic}`)).code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1100)); // so the revocation is after the note
    expect((await board('chain-gone', 'revoke')).code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 3000)); // longer than the other relay's 2 second refresh of the list

    expect(await read(PARTNER, topic)).not.toContain('history '); // the partner relay has not been told about any of it
    compose('exec', '-T', 'partner-relay', 'strfry', '--config=/etc/strfry.conf', 'sync', 'ws://strfry:7777', '--dir', 'down');
    const copied = await read(PARTNER, topic);
    expect(copied).toContain(`history ordinary ${unique}`);
    expect(copied).not.toContain('history big'); // over the partner relay's 2,000 byte limit
    // written while the key was good, so it is copied although the key has been revoked since (a lookup could not say that)
    expect(copied).toContain(`history from a key revoked later ${unique}`);
  });
});

describe.skipIf(!enabled)('BOARD-AC27: the page, served by the real registrar', () => {
  it('BOARD-AC27 gives a browser the page, its settings and its files, and anything else the instructions', async () => {
    const page = await fetch(REGISTRAR, { headers: { accept: 'text/html' } });
    expect(page.headers.get('content-type')).toMatch(/^text\/html/);
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await page.text()).toContain('/app/main.js');
    expect((await fetch(REGISTRAR)).headers.get('content-type')).toMatch(/^text\/markdown/);

    const config = (await (await fetch(`${REGISTRAR}/config.json`)).json()) as { registrar: string; registrarPubkey: string; relays: string[] };
    expect(config.relays).toContain(RELAY);
    expect(config.registrarPubkey).toBe(REGISTRAR_PUBKEY);
    for (const path of ['/app/views.js', '/app/model.js', '/app/style.css', '/src/stats.ts', '/src/boards.ts', '/src/certificate.ts']) {
      expect((await fetch(`${REGISTRAR}${path}`)).status, path).toBe(200);
    }
    expect((await fetch(`${REGISTRAR}/src/policy.ts`)).status).toBe(404);
  });

  it('BOARD-AC27 the page’s own logic reads a note from the real relay the way the command line does', async () => {
    const topic = `web-${Date.now()}`;
    await board('webber', 'keygen');
    expect((await board('webber', 'register', '--platform-key', 'ada-read')).code).toBe(0);
    expect((await board('webber', 'post', `for the page ${topic}`, '--board', `topic:${topic}`, '--label', 'attempt', '--link', 'https://prove2.me/x')).code).toBe(0);
    const [event] = await queryRelay(RELAY, { kinds: [1], '#t': [`qed:topic:${topic}`], limit: 5 });
    const { toNote } = await import('../web/app/model.js');
    const note = toNote(event, () => 'ada', RELAY);
    expect(note).toMatchObject({ account: 'ada', boards: [`qed:topic:${topic}`], labels: ['attempt'], links: ['https://prove2.me/x'], relays: [RELAY] });
    // and the page's own check of who wrote it (the very module it runs, with the vendored signature check) passes on what the real
    // registrar signed and the command line attached
    const { verifyEvent } = await import('../web/app/vendor/verify.js');
    const ctx = certContext({ registrarPubkey: REGISTRAR_PUBKEY, verify: (e) => verifyEvent(e as never), revokedAt: () => undefined });
    expect(checkCertificate(event, ctx)).toMatchObject({ ok: true, handle: 'ada' });
  });
});

describe.skipIf(!enabled)('BOARD-AC28: finding relays other people run, on the real stack', () => {
  it('BOARD-AC28 "listed" reaches every relay the registrar lists with no address typed, and the NIP-05 file says where an account can be found', async () => {
    const topic = `listed-${Date.now()}`;
    await board('lister', 'keygen');
    expect((await board('lister', 'register', '--platform-key', 'ada-read')).code).toBe(0);
    const listed = await boardWith({ BOARD_RELAY: 'listed' }, 'lister', 'post', `to everyone ${topic}`, '--board', `topic:${topic}`);
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out).toMatch(/taken by \d+ of \d+ relays/);
    const read = await boardWith({ BOARD_RELAY: 'listed' }, 'lister', 'read', '--board', `topic:${topic}`);
    expect(read.out.match(new RegExp(`to everyone ${topic}`, 'g'))).toHaveLength(1); // once, however many relays had it
    const shown = await board('lister', 'relays');
    expect(shown.out).toContain(RELAY);

    const nostr = (await (await fetch(`${REGISTRAR}/.well-known/nostr.json?name=ada`)).json()) as { names: Record<string, string>; relays?: Record<string, string[]> };
    expect(nostr.relays?.[nostr.names.ada]).toContain(RELAY);
  });

  it('BOARD-AC28 the page reads a relay somebody else runs only when asked, and checks every note it shows', async () => {
    // the browser's side of this is tested in web-view.test.ts against a stand-in and looked at in headless Edge;
    // here, that the real relay's events pass the very check the page uses
    const { verifyEvent } = await import('../web/app/vendor/verify.js');
    const events = await queryRelay(RELAY, { kinds: [1], limit: 50 });
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(verifyEvent(e as never), e.id).toBe(true);
    // a copy changed after signing (made from plain JSON: a library marks events it has checked, and a spread would copy that mark)
    const tampered = JSON.parse(JSON.stringify(events[0]));
    tampered.content += ' (changed)';
    expect(verifyEvent(tampered)).toBe(false);
  });
});
