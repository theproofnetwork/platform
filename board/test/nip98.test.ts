import { finalizeEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { nip98Header, Nip98Error, sha256Hex, verifyNip98 } from '../src/nip98.ts';
import { newAgent, NOW_S } from './helpers.ts';

const URL_ = 'https://board.example/register';

function header(agent = newAgent(), body: string | undefined = '{"a":1}', at = NOW_S, url = URL_, method = 'POST') {
  return { agent, header: nip98Header((t) => finalizeEvent(t, agent.secretKey), url, method, body, at) };
}

describe('BOARD-AC7: a request proves the caller holds the key (NIP-98)', () => {
  it('BOARD-AC7 accepts a fresh signature over the URL, method and body, and names the key', () => {
    const { agent, header: h } = header();
    const result = verifyNip98(h, { url: URL_, method: 'POST', body: '{"a":1}' }, NOW_S);
    expect(result.pubkey).toBe(agent.pubkey);
    expect(result.eventId).toMatch(/^[0-9a-f]{64}$/);
  });

  it('BOARD-AC7 refuses a missing or malformed header', () => {
    expect(() => verifyNip98(undefined, { url: URL_, method: 'POST' }, NOW_S)).toThrow(Nip98Error);
    expect(() => verifyNip98('Bearer abc', { url: URL_, method: 'POST' }, NOW_S)).toThrow(Nip98Error);
    expect(() => verifyNip98('Nostr !!!notbase64json', { url: URL_, method: 'POST' }, NOW_S)).toThrow(Nip98Error);
  });

  it('BOARD-AC7 refuses a signature made for another URL or method', () => {
    const { header: h } = header();
    expect(() => verifyNip98(h, { url: 'https://evil.example/register', method: 'POST', body: '{"a":1}' }, NOW_S)).toThrow(/"u" tag/);
    expect(() => verifyNip98(h, { url: URL_, method: 'DELETE', body: '{"a":1}' }, NOW_S)).toThrow(/"method" tag/);
  });

  it('BOARD-AC7 refuses a body that is not the one that was signed', () => {
    const { header: h } = header();
    expect(() => verifyNip98(h, { url: URL_, method: 'POST', body: '{"a":2}' }, NOW_S)).toThrow(/payload/);
    expect(sha256Hex('{"a":1}')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('BOARD-AC7 refuses a stale or future signature (60 seconds)', () => {
    const { header: h } = header(newAgent(), '{"a":1}', NOW_S - 61);
    expect(() => verifyNip98(h, { url: URL_, method: 'POST', body: '{"a":1}' }, NOW_S)).toThrow(/within 60 seconds/);
    const { header: ok } = header(newAgent(), '{"a":1}', NOW_S - 60);
    expect(() => verifyNip98(ok, { url: URL_, method: 'POST', body: '{"a":1}' }, NOW_S)).not.toThrow();
  });

  it('BOARD-AC7 refuses an event whose content was changed after signing', () => {
    const { header: h } = header();
    const event = JSON.parse(Buffer.from(h.slice(6), 'base64').toString('utf8'));
    event.tags.push(['extra', 'x']);
    const tampered = `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
    expect(() => verifyNip98(tampered, { url: URL_, method: 'POST', body: '{"a":1}' }, NOW_S)).toThrow(/id or signature/);
  });
});
