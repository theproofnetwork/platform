import { createInterface } from 'node:readline';
import { loadConfig } from './config.ts';
import { handleLine } from './policy-plugin.ts';
import { SlidingWindow } from './ratelimit.ts';
import { createTrust } from './revocations.ts';

/**
 * The process strfry starts as its write-policy plugin
 * (`relay.writePolicy.plugin = "node /app/src/policy-main.ts"`).
 *
 * Who a key belongs to is in each event's certificate, which the registrar signed, so this process needs only
 * the registrar's address (BOARD_REGISTRAR_URL) to read its public key and its revocation list, and optionally the
 * key itself (BOARD_REGISTRAR_PUBKEY) to pin it. It asks nothing per event and holds no secret.
 */

const config = loadConfig();
if (!config.registrarUrl) {
  console.error('policy: set BOARD_REGISTRAR_URL to the registrar this relay trusts (and, to pin it, BOARD_REGISTRAR_PUBKEY)');
  process.exit(1);
}
const trust = createTrust({ registrarUrl: config.registrarUrl, registrarPubkey: config.registrarPubkey || undefined, refreshMs: config.revocationRefreshSeconds * 1000 });
// The first read can fail (the registrar may still be starting): keep trying until it works, then every few minutes.
// The relay starts this process when the first event arrives, so that event waits for the first read (a moment, or a few
// seconds at most) instead of being sent away with "try again".
const firstRead = (async () => {
  while (!(await trust.refresh())) await new Promise((resolve) => setTimeout(resolve, 3000));
  console.error(`policy: trusting registrar key ${trust.pubkey()}`);
  trust.start();
})();
const waitForFirstRead = () => Promise.race([firstRead, new Promise((resolve) => setTimeout(resolve, 8000))]);

const perKey = new SlidingWindow(config.rateLimitPerKeyPerMinute, 60_000);
const perAccount = new SlidingWindow(config.rateLimitPerAccountPerMinute, 60_000);
const perAccountDay = new SlidingWindow(config.rateLimitPerAccountPerDay, 86_400_000);
const perAccountBytes = new SlidingWindow(config.maxBytesPerAccountPerDay, 86_400_000);

const deps = {
  config,
  certs: trust,
  now: () => Date.now(),
  perKey,
  perAccount,
  perAccountDay,
  perAccountBytes,
};

setInterval(() => {
  perKey.prune(Date.now());
  perAccount.prune(Date.now());
  perAccountDay.prune(Date.now());
  perAccountBytes.prune(Date.now());
}, 60_000).unref();

// One request at a time, answered in order (the relay waits for each answer anyway).
let queue: Promise<void> = Promise.resolve();
const lines = createInterface({ input: process.stdin, terminal: false });
lines.on('line', (line) => {
  queue = queue.then(async () => {
    if (!trust.ready()) await waitForFirstRead();
    const answer = await handleLine(line, deps);
    if (answer === null) console.error(`policy: ignored a line that is not a "new" request: ${line.slice(0, 200)}`);
    else process.stdout.write(`${answer}\n`);
  });
});
lines.on('close', () => {
  void queue.then(() => {
    trust.stop();
    process.exit(0);
  });
});
