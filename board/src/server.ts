import { loadConfig } from './config.ts';
import { httpPlatform } from './platform.ts';
import { createRegistrar, sweepBans } from './registrar.ts';
import { Registry } from './registry.ts';
import { loadSigningKey } from './signing.ts';

/** The registrar as a process: `npm run registrar`. Settings come from `BOARD_*` (see config.ts). */

const config = loadConfig();
const registry = new Registry(config.registryPath);
const platform = httpPlatform(config.platformUrl);
const signing = loadSigningKey(process.env, config.signingKeyPath);

const server = createRegistrar({ config, registry, platform, signingKey: signing.secretKey, realIpHeader: process.env.BOARD_REAL_IP_HEADER ?? 'cf-connecting-ip' });
server.listen(config.port, () => {
  console.info(JSON.stringify({ level: 'info', msg: 'registrar listening', port: config.port, publicUrl: config.publicUrl, signingKey: signing.pubkey, madeSigningKey: signing.made }));
});

async function sweep(): Promise<void> {
  const { checked, revokedAccounts } = await sweepBans(registry, platform, Date.now());
  if (revokedAccounts.length > 0) {
    console.info(JSON.stringify({ level: 'info', msg: 'revoked keys of banned accounts', checked, accounts: revokedAccounts }));
  }
}

if (config.banSweepMinutes > 0) {
  void sweep();
  setInterval(() => void sweep(), config.banSweepMinutes * 60_000).unref();
}

function shutdown(): void {
  server.close(() => {
    registry.close();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
