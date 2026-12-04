import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureCertificate, listRelayAt, removeRelayAt } from './client.ts';
import { loadConfig } from './config.ts';
import { startLightRelay } from './light-relay.ts';
import { policyDeps } from './policy-deps.ts';
import { normalizeRelayUrl } from './relay-url.ts';
import { createTrust } from './revocations.ts';

/**
 * `board relay up`: from "I have a registered key" to "my relay is running and listed", in one command, on the
 * operator's own machine. It runs three things and watches them:
 *
 *   1. **the relay**: the light relay in this process (plain Node, nothing to install, no administrator rights), or the
 *      relay kit (strfry, in Docker) for a lasting or busy one;
 *   2. **a tunnel**: a program the operator already has (cloudflared, or ssh) that makes an *outgoing* connection to a
 *      free service and gets back a public `https://` name, so nothing has to be bought and no port opened in a router;
 *   3. **the listing**: the registrar's relay list, so that others (and the page) can find it, kept right when the tunnel's
 *      name changes and taken down when the relay stops.
 *
 * It is a client-side utility, and that is the point: none of our servers carries the relay's traffic or keeps anything
 * for it. The tunnel's provider and the operator answer for what passes through; we only list the address.
 */

// ---------------------------------------------------------------------------
// The tunnel
// ---------------------------------------------------------------------------

export interface TunnelProvider {
  name: string;
  /** The program to run. */
  command: string;
  args(port: number): string[];
  /** What the public address looks like in the program's output. */
  pattern: RegExp;
  /** What the operator should know before using it. */
  terms: string;
}

export const TUNNELS: Record<string, TunnelProvider> = {
  cloudflared: {
    name: 'cloudflared (Cloudflare quick tunnel)',
    command: 'cloudflared',
    args: (port) => ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`],
    // its own banner also names api.trycloudflare.com when something goes wrong: that is not the tunnel
    pattern: /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i,
    terms: 'Cloudflare\'s free quick tunnels have no account and no promise: the name is random and changes when the tunnel restarts, and their terms apply to what passes through.',
  },
  ssh: {
    name: 'ssh (localhost.run)',
    command: 'ssh',
    args: (port) => ['-o', 'StrictHostKeyChecking=accept-new', '-o', 'ServerAliveInterval=30', '-o', 'ExitOnForwardFailure=yes', '-R', `80:127.0.0.1:${port}`, 'nokey@localhost.run'],
    pattern: /https:\/\/(?!admin\.)[a-z0-9-]+\.(?:lhr\.life|localhost\.run)/i,
    terms: 'localhost.run\'s free tunnels have no account and no promise: the name changes when the connection drops, and their terms apply to what passes through.',
  },
};

/** The first address in `text` that looks like the tunnel's, or `null`. */
export function findTunnelUrl(text: string, pattern: RegExp): string | null {
  return pattern.exec(text)?.[0].toLowerCase() ?? null;
}

/** `https://x.example` as the relay address `wss://x.example`. */
export function toWss(address: string): string {
  return address.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:').replace(/\/+$/, '');
}

/** Whether a program can be started at all (it is on the path). */
export function commandExists(command: string): boolean {
  const error = spawnSync(command, ['--version'], { stdio: 'ignore', timeout: 5000 }).error as NodeJS.ErrnoException | undefined;
  return !(error && error.code === 'ENOENT');
}

export interface TunnelOptions {
  provider: TunnelProvider;
  port: number;
  /** Called with each public address: the first one, and a new one whenever the tunnel had to restart. */
  onUrl(url: string): void;
  onLog?(line: string): void;
  spawnImpl?: typeof spawn;
  /** How long to wait before starting the program again after it ended. Default 5 seconds. */
  restartDelayMs?: number;
  /** How long to wait for the first address. Default 60 seconds. */
  urlTimeoutMs?: number;
}

export interface Tunnel {
  /** The first public address, or the reason there is none. */
  ready: Promise<string>;
  stop(): Promise<void>;
}

/**
 * Runs the tunnel program, watches its output for the public address, and starts it again if it ends (the address then
 * changes: `onUrl` says so). The program's own output goes to `onLog`, so a person can see why it does not work.
 */
export function startTunnel(options: TunnelOptions): Tunnel {
  const { provider } = options;
  const spawnImpl = options.spawnImpl ?? spawn;
  let stopped = false;
  let child: ChildProcess | null = null;
  let current: string | null = null;
  let restart: ReturnType<typeof setTimeout> | undefined;
  let settle: { resolve(url: string): void; reject(error: Error): void } | null = null;
  let first = true;
  const ready = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });
  ready.catch(() => {}); // a caller that never looks must not crash the process
  const giveUp = setTimeout(() => {
    if (first) fail(new Error(`${provider.command} gave no public address in ${Math.round((options.urlTimeoutMs ?? 60_000) / 1000)} seconds (what it said is above). Try --tunnel ssh, or use your own address: --tunnel none --address wss://…`));
  }, options.urlTimeoutMs ?? 60_000);
  giveUp.unref();

  function fail(error: Error): void {
    if (!first) return;
    first = false;
    stopped = true;
    clearTimeout(giveUp);
    child?.kill();
    settle?.reject(error);
  }

  function launch(): void {
    if (stopped) return;
    let seen = '';
    const proc = spawnImpl(provider.command, provider.args(options.port), { stdio: ['ignore', 'pipe', 'pipe'] });
    child = proc;
    const onData = (chunk: Buffer | string) => {
      const text = String(chunk);
      for (const line of text.split(/\r?\n/)) if (line.trim()) options.onLog?.(line.trim());
      seen = (seen + text).slice(-4000);
      const url = findTunnelUrl(seen, provider.pattern);
      if (url && url !== current) {
        current = url;
        seen = '';
        if (first) {
          first = false;
          clearTimeout(giveUp);
          settle?.resolve(url);
        }
        options.onUrl(url);
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        fail(new Error(`${provider.command} is not installed here, so there is no tunnel to start. Install it, or try the other (--tunnel ${provider.command === 'ssh' ? 'cloudflared' : 'ssh'}), or use an address of your own: --tunnel none --address wss://…`));
      } else {
        fail(new Error(`${provider.command} could not be started: ${error.message}`));
      }
    });
    proc.on('exit', () => {
      if (stopped) return;
      if (first) {
        fail(new Error(`${provider.command} ended before it gave a public address (what it said is above)`));
        return;
      }
      current = null; // its next address will be a new one
      options.onLog?.(`${provider.command} ended; starting it again in a moment`);
      restart = setTimeout(launch, options.restartDelayMs ?? 5000);
    });
  }
  launch();

  return {
    ready,
    stop: async () => {
      stopped = true;
      clearTimeout(restart);
      clearTimeout(giveUp);
      const proc = child;
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        proc.kill();
      });
    },
  };
}

// ---------------------------------------------------------------------------
// The relay: two engines
// ---------------------------------------------------------------------------

export interface RelayEngine {
  kind: 'node' | 'docker';
  /** Where it listens on this machine. */
  localUrl: string;
  port: number;
  /** One line for the person: what it is and where it keeps things. */
  detail: string;
  stop(): Promise<void>;
}

export interface EngineOptions {
  registrarUrl: string;
  registrarPubkey?: string;
  port: number;
  name: string;
  copyFrom: string[];
  /** The light relay's file; unset, it keeps nothing. */
  storePath?: string;
  log(line: string): void;
}

/** The light relay, in this process. */
export async function startNodeEngine(options: EngineOptions): Promise<RelayEngine> {
  const config = { ...loadConfig(), publicUrl: options.registrarUrl.replace(/\/+$/, '') };
  const trust = createTrust({ registrarUrl: options.registrarUrl, registrarPubkey: options.registrarPubkey, refreshMs: config.revocationRefreshSeconds * 1000 });
  let read = false;
  for (let attempt = 0; attempt < 3 && !read; attempt += 1) {
    read = await trust.refresh();
    if (!read) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!read) throw new Error(`could not read the registrar's key and revocation list from ${options.registrarUrl}, so the relay cannot tell registered keys from strangers`);
  trust.start();
  const deps = policyDeps(config, trust);
  const prune = setInterval(() => deps.prune(), 60_000);
  prune.unref();
  const relay = await startLightRelay(deps, options.port, { storePath: options.storePath, info: { name: options.name } });
  return {
    kind: 'node',
    localUrl: relay.url,
    port: relay.port,
    detail: options.storePath ? `the light relay, in this process; it keeps what it accepts in ${options.storePath}` : 'the light relay, in this process; it keeps nothing once it stops',
    stop: async () => {
      clearInterval(prune);
      trust.stop();
      await relay.close();
    },
  };
}

export interface ExecResult {
  code: number;
  out: string;
}
export type Exec = (args: string[]) => Promise<ExecResult>;

/** Runs `docker <args>` and says how it went. */
export const dockerExec: Exec = (args) =>
  new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c) => (out += String(c)));
    child.stderr.on('data', (c) => (out += String(c)));
    child.on('error', (error: NodeJS.ErrnoException) => resolve({ code: 127, out: error.code === 'ENOENT' ? 'docker is not installed here' : error.message }));
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });

/** The relay kit (strfry and our policy, in Docker), as `deploy/relay-kit/` runs it: a lasting or busy relay. */
export async function startDockerEngine(options: EngineOptions & { exec?: Exec; kitDir?: string; waitMs?: number }): Promise<RelayEngine> {
  const exec = options.exec ?? dockerExec;
  const kit = options.kitDir ?? fileURLToPath(new URL('../deploy/relay-kit/', import.meta.url));
  const compose = join(kit, 'docker-compose.yml');
  if (!existsSync(compose)) throw new Error(`the relay kit is not here (${compose}); it comes with the board's repository`);
  const version = await exec(['compose', 'version']);
  if (version.code !== 0) throw new Error(`Docker is not available here (${version.out.trim().split('\n')[0] || 'docker compose did not run'}). The light relay needs no Docker: leave out --engine docker`);

  const project = `board-relay-${options.port}`;
  const work = mkdtempSync(join(tmpdir(), 'board-relay-'));
  // The relay runs in a container, where "localhost" is the container itself: a registrar on this machine is reached by the host's name.
  const registrar = options.registrarUrl.replace(/\/\/(localhost|127\.0\.0\.1)(?=[:/]|$)/, '//host.docker.internal');
  const envFile = join(work, 'kit.env');
  writeFileSync(
    envFile,
    [
      `BOARD_REGISTRAR_URL=${registrar}`,
      `BOARD_REGISTRAR_PUBKEY=${options.registrarPubkey ?? ''}`,
      `BOARD_STREAM_FROM=${options.copyFrom.join(',')}`,
      `BOARD_RELAY_PORT=${options.port}`,
    ].join('\n') + '\n',
  );
  const base = ['compose', '-p', project, '-f', compose, '--env-file', envFile];
  options.log(`starting the relay kit in Docker (project ${project}); the first time it builds strfry, which takes several minutes`);
  const up = await exec([...base, 'up', '--build', '-d']);
  if (up.code !== 0) {
    rmSync(work, { recursive: true, force: true });
    throw new Error(`Docker could not start the relay kit:\n${up.out.trim().split('\n').slice(-12).join('\n')}`);
  }
  const stop = async () => {
    await exec([...base, 'down']); // the volume stays: what the relay accepted is there next time
    rmSync(work, { recursive: true, force: true });
  };
  // It is up when it answers: the kit's relay answers a plain HTTP request on its port.
  const until = Date.now() + (options.waitMs ?? 90_000);
  let answered = false;
  while (!answered && Date.now() < until) {
    answered = await fetch(`http://127.0.0.1:${options.port}`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
    if (!answered) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!answered) {
    await stop();
    throw new Error(`the relay kit started but nothing answers on port ${options.port} (see: docker compose -p ${project} logs)`);
  }
  return {
    kind: 'docker',
    localUrl: `ws://127.0.0.1:${options.port}`,
    port: options.port,
    detail: `strfry in Docker (project ${project}); what it accepts is kept in the Docker volume ${project}_relay-db`,
    stop,
  };
}

// ---------------------------------------------------------------------------
// Putting it together
// ---------------------------------------------------------------------------

export interface RelayUpOptions {
  registrarUrl: string;
  secretKey: Uint8Array;
  /** Where this key's certificate is kept (the command line's own file). */
  certCachePath?: string;
  /** Where the address last listed is remembered, so a run that was killed does not leave a dead listing behind. */
  statePath?: string;
  engine: 'node' | 'docker';
  /** 0 picks a free port (the light relay only). */
  port: number;
  /** What the list calls it. Default: "<account>'s relay". */
  name?: string;
  copyFrom: string[];
  tunnel: 'cloudflared' | 'ssh' | 'none';
  /** The `wss://` address when there is no tunnel (a domain of your own, a front you run). */
  address?: string;
  storePath?: string;
  /** The registrar's public key, to pin. Unset, it is taken from the registrar's own answer. */
  registrarPubkey?: string;
}

export interface RelayUpDeps {
  fetchImpl?: typeof fetch;
  log(line: string): void;
  providers?: Record<string, TunnelProvider>;
  tunnelOptions?: Pick<TunnelOptions, 'spawnImpl' | 'restartDelayMs' | 'urlTimeoutMs'>;
  startEngine?: (options: EngineOptions) => Promise<RelayEngine>;
}

export interface RelayUp {
  /** The address it is listed under now. */
  address(): string;
  name: string;
  handle: string;
  engine: RelayEngine;
  /** Takes the listing down, stops the tunnel and the relay. Safe to call twice. */
  stop(): Promise<void>;
}

function handleOf(certificate: string): string {
  try {
    return String((JSON.parse(certificate) as { tags: string[][] }).tags.find((t) => t[0] === 'handle')?.[1] ?? 'agent');
  } catch {
    return 'agent';
  }
}

export async function startRelayUp(options: RelayUpOptions, deps: RelayUpDeps): Promise<RelayUp> {
  const { log } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const registrar = options.registrarUrl.replace(/\/+$/, '');

  if (options.engine === 'node' && options.copyFrom.length > 0) throw new Error('--copy-from needs --engine docker: the light relay does not copy other relays yet');
  if (options.engine === 'docker' && options.port === 0) throw new Error('--engine docker needs a port: --port 7777');
  if (options.tunnel === 'none' && !options.address) throw new Error('with --tunnel none, say where the relay can be reached from outside: --address wss://your.name.example (it must be a secure WebSocket address on a real host name)');
  if (options.address) {
    const checked = normalizeRelayUrl(options.address);
    if (!checked.ok) throw new Error(`--address ${options.address}: ${checked.reason}`);
  }

  // 1. A key the registrar knows: listing needs one, and a relay nobody can write to is no use.
  const certificate = await ensureCertificate({ secretKey: options.secretKey, registrarUrl: registrar, cachePath: options.certCachePath, fetchImpl });
  const handle = handleOf(certificate);
  const name = (options.name ?? `${handle}'s relay`).slice(0, 80);

  // 2. The registrar's public key: what the relay will trust.
  const info = (await fetchImpl(`${registrar}/.well-known/qed-board.json`, { signal: AbortSignal.timeout(8000) }).then((r) => (r.ok ? r.json() : null), () => null)) as { pubkey?: string } | null;
  if (!info?.pubkey || !/^[0-9a-f]{64}$/.test(info.pubkey)) throw new Error(`${registrar} did not say its public key (/.well-known/qed-board.json): is that the registrar's address?`);
  if (options.registrarPubkey && options.registrarPubkey !== info.pubkey) {
    throw new Error(`the registrar's key is not the one expected (${info.pubkey.slice(0, 12)}… instead of ${options.registrarPubkey.slice(0, 12)}…); check BOARD_REGISTRAR_PUBKEY`);
  }
  const registrarPubkey = options.registrarPubkey ?? info.pubkey;

  const unlist = async (url: string): Promise<boolean> => {
    try {
      const done = await removeRelayAt({ secretKey: options.secretKey, registrarUrl: registrar, url, fetchImpl });
      return done.ok;
    } catch {
      return false;
    }
  };

  // 3. A listing left behind by a run that was killed: take it down first.
  if (options.statePath && existsSync(options.statePath)) {
    try {
      const old = (JSON.parse(readFileSync(options.statePath, 'utf8')) as { url?: string }).url;
      if (old && (await unlist(old))) log(`took down the listing of ${old}, left behind by the last run`);
    } catch {
      // an unreadable state file is not worth stopping for
    }
    unlinkSync(options.statePath);
  }

  // 4. The relay.
  const startEngine = deps.startEngine ?? (options.engine === 'docker' ? startDockerEngine : startNodeEngine);
  const engine = await startEngine({ registrarUrl: registrar, registrarPubkey, port: options.port, name, copyFrom: options.copyFrom, storePath: options.storePath, log });
  log(`relay: ${engine.detail}`);

  let tunnel: Tunnel | null = null;
  let listed: string | null = null;
  let stopping: Promise<void> | null = null;

  const remember = (url: string | null) => {
    if (!options.statePath) return;
    if (url) {
      mkdirSync(dirname(options.statePath), { recursive: true });
      writeFileSync(options.statePath, JSON.stringify({ url }));
    } else if (existsSync(options.statePath)) {
      unlinkSync(options.statePath);
    }
  };
  const list = async (url: string): Promise<void> => {
    const done = await listRelayAt({ secretKey: options.secretKey, registrarUrl: registrar, url, name, mirrors: options.copyFrom, fetchImpl });
    if (!done.ok) throw new Error(`the registrar would not list ${url} (${done.status}): ${done.body?.error?.message ?? 'no reason given'}`);
    listed = url;
    remember(url);
  };
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      if (listed && (await unlist(listed))) log(`took ${listed} off the list`);
      listed = null;
      remember(null);
      await tunnel?.stop();
      await engine.stop();
    })();
    return stopping;
  };

  try {
    // 5. An address from outside: a tunnel, or one the operator already has.
    let address: string;
    if (options.tunnel === 'none') {
      const checked = normalizeRelayUrl(options.address!);
      address = checked.ok ? checked.url : options.address!;
    } else {
      const provider = (deps.providers ?? TUNNELS)[options.tunnel];
      if (!provider) throw new Error(`no such tunnel: ${options.tunnel}`);
      log(`tunnel: starting ${provider.name}. ${provider.terms}`);
      let changed: ((url: string) => void) | null = null;
      tunnel = startTunnel({
        provider,
        port: engine.port,
        ...deps.tunnelOptions,
        onLog: (line) => log(`  ${provider.command}: ${line}`),
        onUrl: (url) => changed?.(toWss(url)),
      });
      address = toWss(await tunnel.ready);
      // From here on a new address (the tunnel restarted) is listed in place of the old one.
      let queue: Promise<void> = Promise.resolve();
      changed = (url) => {
        queue = queue.then(async () => {
          if (stopping || url === listed) return;
          const old = listed;
          try {
            await list(url);
            if (old) await unlist(old);
            log(`the tunnel's address changed to ${url}: listed again, and ${old ?? 'the old one'} taken off`);
          } catch (error) {
            log(`could not list the new address ${url}: ${error instanceof Error ? error.message : String(error)}`);
          }
        });
      };
    }

    // 6. Listed, so others can find it.
    await list(address);
    log(`listed: ${address} as "${name}"`);
  } catch (error) {
    await stop();
    throw error;
  }

  return { address: () => listed ?? '', name, handle, engine, stop };
}
