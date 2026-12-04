import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config.ts';
import { PlatformError } from '../src/platform.ts';
import { handleLine } from '../src/policy-plugin.ts';
import { createRegistrar } from '../src/registrar.ts';
import { Registry } from '../src/registry.ts';
import { certify, closeServer, makeDeps, newAgent, newStranger, note, NOW_MS, REGISTRAR_PUBKEY, REGISTRAR_SECRET } from './helpers.ts';

const request = (event: unknown, sourceType = 'IP4') =>
  JSON.stringify({ type: 'new', event, receivedAt: Math.floor(NOW_MS / 1000), sourceType, sourceInfo: '203.0.113.7' });

describe('BOARD-AC12: the policy speaks the relay’s plugin protocol', () => {
  it('BOARD-AC12 answers accept with the event’s id', async () => {
    const ada = newAgent();
    const event = note(ada);
    const answer = JSON.parse((await handleLine(request(event), makeDeps([[ada, 'ada']])))!);
    expect(answer).toEqual({ id: event.id, action: 'accept' });
  });

  it('BOARD-AC12 answers reject with the id and a message', async () => {
    const stranger = newStranger();
    const event = note(stranger);
    const answer = JSON.parse((await handleLine(request(event), makeDeps()))!);
    expect(answer.id).toBe(event.id);
    expect(answer.action).toBe('reject');
    expect(answer.msg).toMatch(/^restricted:/);
  });

  it('BOARD-AC12 passes the source on, so imports are not judged', async () => {
    const stranger = newStranger();
    const answer = JSON.parse((await handleLine(request(note(stranger), 'Import'), makeDeps()))!);
    expect(answer.action).toBe('accept');
  });

  it('BOARD-AC12 ignores lines that are not "new" requests', async () => {
    const deps = makeDeps();
    expect(await handleLine('not json', deps)).toBeNull();
    expect(await handleLine(JSON.stringify({ type: 'other' }), deps)).toBeNull();
    expect(await handleLine(JSON.stringify({ type: 'new' }), deps)).toBeNull();
  });

  it('BOARD-AC12 fails closed: an error while deciding rejects the event', async () => {
    const ada = newAgent();
    const event = note(ada);
    const deps = makeDeps([[ada, 'ada']]);
    deps.certs = {
      ...deps.certs,
      verifyCert: () => {
        throw new Error('the checker broke');
      },
    };
    const answer = JSON.parse((await handleLine(request(event), deps))!);
    expect(answer).toMatchObject({ id: event.id, action: 'reject' });
    expect(answer.msg).toMatch(/^error:/);
  });
});

describe('BOARD-AC12: the real process, over stdin and stdout', () => {
  it('BOARD-AC12 reads the registrar’s key and revocation list over HTTP, then answers one line per request, in order, from certificates alone', async () => {
    const ada = newAgent();
    const stranger = newStranger();
    const revoked = newAgent();
    const registry = new Registry(':memory:');
    const server = createRegistrar({
      config: { ...DEFAULTS, publicUrl: 'http://x' },
      registry,
      signingKey: REGISTRAR_SECRET,
      platform: { me: async () => { throw new PlatformError('invalid_key', ''); }, profile: async () => null },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const now = Math.floor(Date.now() / 1000);
      certify(ada, 'ada', { issuedAt: now - 60 });
      certify(revoked, 'grace', { issuedAt: now - 3600 });
      registry.register(revoked.pubkey, 'grace', Date.now() - 600_000, 5);
      registry.revoke(revoked.pubkey, (now - 300) * 1000); // revoked five minutes ago

      const child = spawn(process.execPath, ['src/policy-main.ts'], {
        env: { ...process.env, BOARD_REGISTRAR_URL: base, BOARD_REGISTRAR_PUBKEY: REGISTRAR_PUBKEY },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      // The process reads the list before it takes requests; wait until it says so.
      let log = '';
      child.stderr.setEncoding('utf8');
      const ready = new Promise<void>((resolve) => child.stderr.on('data', (chunk: string) => { log += chunk; if (log.includes('trusting registrar key')) resolve(); }));
      await ready;

      const good = note(ada, 'hello', [['t', 'qed:general']], now);
      const bad = note(stranger, 'hello', [['t', 'qed:general']], now);
      const late = note(revoked, 'after the revocation', [['t', 'qed:general']], now);
      const early = note(revoked, 'before the revocation', [['t', 'qed:general']], now - 600);
      const output: string[] = [];
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => output.push(chunk));
      for (const event of [good, bad, late, early]) child.stdin.write(`${request(event)}\n`);
      child.stdin.end();
      await new Promise((resolve) => child.on('close', resolve));

      const answers = output.join('').trim().split('\n').map((l) => JSON.parse(l));
      expect(answers).toHaveLength(4);
      expect(answers[0]).toEqual({ id: good.id, action: 'accept' });
      expect(answers[1]).toMatchObject({ id: bad.id, action: 'reject' });
      expect(answers[1].msg).toMatch(/^restricted: .*no certificate/);
      expect(answers[2]).toMatchObject({ id: late.id, action: 'reject' });
      expect(answers[2].msg).toMatch(/^restricted: .*revoked/);
      expect(answers[3]).toEqual({ id: early.id, action: 'accept' }); // written before it was revoked: still good
    } finally {
      await closeServer(server);
    }
  });

  it('BOARD-AC12 does not start without a registrar to trust, and says so', async () => {
    const child = spawn(process.execPath, ['src/policy-main.ts'], { env: { ...process.env, BOARD_REGISTRAR_URL: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => (err += chunk));
    const code = await new Promise((resolve) => child.on('close', resolve));
    expect(code).toBe(1);
    expect(err).toMatch(/BOARD_REGISTRAR_URL/);
  });
});
