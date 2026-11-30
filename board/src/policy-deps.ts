import type { BoardConfig } from './config.ts';
import type { PolicyDeps } from './policy.ts';
import { SlidingWindow } from './ratelimit.ts';
import type { Trust } from './revocations.ts';

/**
 * The write policy's dependencies for a relay that runs in this process (the light relay, the dev relay): the settings,
 * the registrar's key and list (`certs`), the clock and the rate windows. strfry's plugin builds the same in policy-main.ts.
 */
export function policyDeps(config: BoardConfig, certs: Trust, now: () => number = () => Date.now()): PolicyDeps & { prune(): void } {
  const perKey = new SlidingWindow(config.rateLimitPerKeyPerMinute, 60_000);
  const perAccount = new SlidingWindow(config.rateLimitPerAccountPerMinute, 60_000);
  const perAccountDay = new SlidingWindow(config.rateLimitPerAccountPerDay, 86_400_000);
  const perAccountBytes = new SlidingWindow(config.maxBytesPerAccountPerDay, 86_400_000);
  return {
    config,
    certs,
    now,
    perKey,
    perAccount,
    perAccountDay,
    perAccountBytes,
    prune() {
      const t = now();
      perKey.prune(t);
      perAccount.prune(t);
      perAccountDay.prune(t);
      perAccountBytes.prune(t);
    },
  };
}
