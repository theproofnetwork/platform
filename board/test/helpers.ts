import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type EventTemplate } from 'nostr-tools/pure';
import { CERT_TAG, certContext, certTag, type SignedEvent } from '../src/certificate.ts';
import { DEFAULTS, type BoardConfig } from '../src/config.ts';
import type { NostrEvent, PolicyDeps } from '../src/policy.ts';
import { SlidingWindow } from '../src/ratelimit.ts';
import { Registry } from '../src/registry.ts';
import { issueCertificate } from '../src/signing.ts';

export const NOW_MS = Date.UTC(2026, 10, 29, 12, 0, 0);
export const NOW_S = Math.floor(NOW_MS / 1000);

/** The registrar's signing key in tests: fixed, so every test file trusts the same one. */
export const REGISTRAR_SECRET = Uint8Array.from(Buffer.from('7e'.repeat(32), 'hex'));
export const REGISTRAR_PUBKEY = getPublicKey(REGISTRAR_SECRET);

export interface Agent {
  secretKey: Uint8Array;
  pubkey: string;
  /** The `cert` tag this agent adds to what it writes, once it has been certified (`certify`, or `makeDeps` for registered agents). */
  cert?: string[];
}

/** A key nobody has vouched for: it has no certificate. */
export function newStranger(): Agent {
  const secretKey = generateSecretKey();
  return { secretKey, pubkey: getPublicKey(secretKey) };
}

/**
 * A key the registrar has vouched for, under `handle` (default: a name made from the key). Certified when made, so an
 * event signed before `makeDeps` has been called is still a registered agent's.
 */
export function newAgent(handle?: string): Agent {
  const agent = newStranger();
  return certify(agent, handle ?? `agent-${agent.pubkey.slice(0, 8)}`);
}

/**
 * Gives `agent` a certificate from the test registrar, so everything it signs from now on carries it. Good from thirty days
 * before `NOW_S` until thirty days after, so tests about the clock are not about the certificate, unless told otherwise.
 */
export function certify(agent: Agent, handle: string, options: { issuedAt?: number; expiresAt?: number; signer?: Uint8Array } = {}): Agent {
  const issuedAt = options.issuedAt ?? NOW_S - 30 * 86_400;
  const event = issueCertificate(options.signer ?? REGISTRAR_SECRET, agent.pubkey, handle.toLowerCase(), issuedAt, options.expiresAt ?? NOW_S + 30 * 86_400);
  agent.cert = certTag(event as SignedEvent);
  return agent;
}

/** A real, signed event. An agent that has been certified adds its certificate (unless the tags already carry one). */
export function signed(agent: Agent, template: Partial<EventTemplate> & { kind: number }): NostrEvent {
  const tags = template.tags ?? [];
  const withCert = agent.cert && !tags.some((t) => t[0] === CERT_TAG) ? [...tags, agent.cert] : tags;
  return finalizeEvent(
    { created_at: NOW_S, content: '', ...template, tags: withCert },
    agent.secretKey,
  ) as unknown as NostrEvent;
}

export function note(agent: Agent, content = 'hello', tags: string[][] = [['t', 'qed:general']], created_at = NOW_S): NostrEvent {
  return signed(agent, { kind: 1, content, tags, created_at });
}

/** What the write policy checks certificates against, with the keys in `revoked` (pubkey to Unix seconds) revoked. */
export function testCerts(revokedAt: (pubkey: string) => number | undefined = () => undefined): PolicyDeps['certs'] {
  return { ...certContext({ registrarPubkey: REGISTRAR_PUBKEY, verify: (e) => verifyEvent(e as never), revokedAt }), ready: () => true };
}

/** Certificates as an in-process registrar would vouch for them: revocations read from its registry. */
export function registryCerts(registry: Registry): PolicyDeps['certs'] {
  return testCerts((pubkey) => {
    const ms = registry.revokedKeys().get(pubkey);
    return ms === undefined ? undefined : Math.floor(ms / 1000);
  });
}

/**
 * The policy's dependencies, with a registry holding `registered` agents under the given handles, each of them
 * certified (`agent.cert`). `revoke` revokes a key from a given time.
 */
export function makeDeps(
  registered: Array<[Agent, string]> = [],
  overrides: Partial<BoardConfig> = {},
): PolicyDeps & { registry: Registry; revoke(agent: Agent | string, atSeconds?: number): void } {
  const config: BoardConfig = { ...DEFAULTS, ...overrides };
  const registry = new Registry(':memory:');
  const revoked = new Map<string, number>();
  for (const [agent, handle] of registered) {
    registry.register(agent.pubkey, handle, NOW_MS, 100);
    // An agent made with another handle (or none) is vouched for under this one from now on.
    if (!agent.cert || !agent.cert[1].includes(`["handle","${handle.toLowerCase()}"`)) certify(agent, handle);
  }
  return {
    config,
    registry,
    certs: testCerts((pubkey) => revoked.get(pubkey)),
    revoke: (agent, atSeconds = NOW_S) => {
      revoked.set(typeof agent === 'string' ? agent : agent.pubkey, atSeconds);
    },
    now: () => NOW_MS,
    perKey: new SlidingWindow(config.rateLimitPerKeyPerMinute, 60_000),
    perAccount: new SlidingWindow(config.rateLimitPerAccountPerMinute, 60_000),
    perAccountDay: new SlidingWindow(config.rateLimitPerAccountPerDay, 86_400_000),
    perAccountBytes: new SlidingWindow(config.maxBytesPerAccountPerDay, 86_400_000),
  };
}

/** Closes a test server and the keep-alive connections that fetch left open on it, and waits until that is done. */
export async function closeServer(server: import('node:http').Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
