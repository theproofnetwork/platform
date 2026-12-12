import { verifyEvent } from 'nostr-tools/pure';
import { certContext, parseRevocations, type CertContext, type SignedEvent } from './certificate.ts';

/**
 * What a relay, or the command line, needs from the registrar to judge certificates: its public key and the
 * revocation list. Everything else is in the events themselves.
 *
 * The list is fetched at start and then every few minutes, checked against the registrar's key, and the last good
 * one is kept if the registrar cannot be reached later (a relay must not stop taking posts because the registrar is
 * having a bad hour; certificates run out on their own, in days). Until the first good list has been read the relay
 * says "try again later" instead of guessing.
 */

export interface TrustOptions {
  /** The registrar's public address. */
  registrarUrl: string;
  /** Its public key. Unset: taken from `<registrarUrl>/.well-known/qed-board.json` (trust on first use; pin it in production). */
  registrarPubkey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** How often the list is read again, in milliseconds. Default 2 minutes. */
  refreshMs?: number;
  timeoutMs?: number;
}

export interface Trust extends CertContext {
  /** True once a revocation list has been read and checked. */
  ready(): boolean;
  /** Reads the key (if it was not given) and the list now. Resolves to whether it succeeded; never throws. */
  refresh(): Promise<boolean>;
  /** Reads again every `refreshMs` until `stop`. */
  start(): void;
  stop(): void;
  /** When the list in use was issued (Unix seconds), or null. */
  listIssuedAt(): number | null;
  /** The key in use, for saying what is trusted. */
  pubkey(): string | null;
}

export function createTrust(options: TrustOptions): Trust {
  const base = options.registrarUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5000;
  let registrarPubkey = options.registrarPubkey ?? '';
  let revoked = new Map<string, number>();
  let issuedAt: number | null = null;
  let loaded = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let context: CertContext | null = null;

  const verify = (event: SignedEvent) => verifyEvent(event as never);
  const contextFor = () => {
    if (!context || context.registrarPubkey !== registrarPubkey) {
      context = certContext({ registrarPubkey, verify, revokedAt: (pubkey) => revoked.get(pubkey) });
    }
    return context;
  };

  async function getJson(path: string): Promise<unknown> {
    const res = await fetchImpl(`${base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`${path} answered ${res.status}`);
    return res.json();
  }

  async function refresh(): Promise<boolean> {
    try {
      if (!registrarPubkey) {
        const info = (await getJson('/.well-known/qed-board.json')) as { pubkey?: unknown };
        if (typeof info.pubkey !== 'string' || !/^[0-9a-f]{64}$/.test(info.pubkey)) throw new Error('the registrar did not say its public key');
        registrarPubkey = info.pubkey;
        console.warn(`registrar key ${registrarPubkey} taken from ${base}; set BOARD_REGISTRAR_PUBKEY to pin it`);
      }
      const list = parseRevocations(await getJson('/revoked'), registrarPubkey, verify);
      if (!list) throw new Error('the revocation list is not signed by the registrar key');
      // An older list than the one in use is not an update (a stale cache in front of the registrar).
      if (issuedAt === null || list.issuedAt >= issuedAt) {
        revoked = list.keys;
        issuedAt = list.issuedAt;
      }
      loaded = true;
      return true;
    } catch (error) {
      console.warn(`could not read the revocation list from ${base}: ${error instanceof Error ? error.message : String(error)}${loaded ? ' (keeping the last one)' : ''}`);
      return false;
    }
  }

  return {
    get registrarPubkey() {
      return registrarPubkey;
    },
    verifyCert: (raw, event) => contextFor().verifyCert(raw, event),
    revokedAt: (pubkey) => revoked.get(pubkey),
    ready: () => loaded && registrarPubkey !== '',
    refresh,
    start() {
      if (timer) return;
      timer = setInterval(() => void refresh(), options.refreshMs ?? 120_000);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    listIssuedAt: () => issuedAt,
    pubkey: () => registrarPubkey || null,
  };
}
