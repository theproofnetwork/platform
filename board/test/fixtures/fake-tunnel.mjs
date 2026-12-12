// A stand-in for a tunnel program (cloudflared, ssh), for tests: it says it has a public address, and then does nothing,
// as the real ones do. Each time it is started it says a new address, as a real quick tunnel does.
//
//   node fake-tunnel.mjs <state file> <label> [<exit after ms>] [<what to say: banner | silent | nothing>]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const [stateFile, label = 'one', lifetime = '0', mode = 'banner'] = process.argv.slice(2);
const n = (existsSync(stateFile) ? Number(readFileSync(stateFile, 'utf8')) : 0) + 1;
writeFileSync(stateFile, String(n));

if (mode === 'banner') {
  process.stderr.write('2026-11-30T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...\n');
  process.stderr.write('2026-11-30T10:00:01Z ERR failed to request something from https://api.trycloudflare.com/tunnel: not that one\n');
  process.stderr.write(`|  https://${label}-${n}.tunnel.example.org                      |\n`);
}
if (Number(lifetime) > 0) setTimeout(() => process.exit(0), Number(lifetime));
else if (mode !== 'nothing') setInterval(() => {}, 1000);
else process.exit(0);
