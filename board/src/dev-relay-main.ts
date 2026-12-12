import { loadConfig } from './config.ts';
import { startLightRelay } from './light-relay.ts';
import { policyDeps } from './policy-deps.ts';
import { createTrust } from './revocations.ts';

/**
 * `npm run dev-relay`: the light relay (light-relay.ts) on ws://127.0.0.1:7777 with the real write policy, trusting the
 * registrar at BOARD_REGISTRAR_URL (default http://localhost:8080). It keeps everything in memory unless
 * BOARD_LIGHT_STORE names a file. For trying the CLI on this machine before the real relay (strfry, in Docker) runs; to
 * run one for other people, `board relay up` does this and the rest (a tunnel, the listing).
 */

const config = loadConfig();
const trust = createTrust({ registrarUrl: config.registrarUrl || 'http://localhost:8080', registrarPubkey: config.registrarPubkey || undefined, refreshMs: config.revocationRefreshSeconds * 1000 });
while (!(await trust.refresh())) await new Promise((resolve) => setTimeout(resolve, 2000));
trust.start();
const deps = policyDeps(config, trust);
setInterval(() => deps.prune(), 60_000).unref();
const relay = await startLightRelay(deps, Number(process.env.BOARD_DEV_RELAY_PORT ?? 7777), { storePath: process.env.BOARD_LIGHT_STORE || undefined });
console.info(`light relay (${process.env.BOARD_LIGHT_STORE ? `kept in ${process.env.BOARD_LIGHT_STORE}` : 'memory only'}) listening on ${relay.url}`);
