import { DurableObject } from 'cloudflare:workers';
import { MarketLock } from './market-queue';

const MAX_MS = 60_000;
const within = (ms: number) => Math.max(0, Math.min(MAX_MS, Number.isFinite(ms) ? ms : MAX_MS));

/**
 * One Durable Object for each market, named by the market's id: whose turn it is to write that market (#363, step 2).
 * Only `worker.ts` exports it, and only a deployment that declares it (`cloudflare.config.ts`, `MARKET_RUNNER`) has
 * the binding. The work is not done here: the web Worker runs its own transaction while it holds the turn
 * (`market-runner.ts` says why, and what happens when this fails). Nothing is stored, so the object holds no state
 * worth keeping and a restart only forgets who waited.
 */
export class MarketQueue extends DurableObject {
  private readonly lock = new MarketLock();

  /** Resolves with a ticket when it is the caller's turn, or `null` when it was not in `maxWaitMs`. */
  acquire(maxWaitMs: number, leaseMs: number): Promise<string | null> {
    return this.lock.acquire(within(maxWaitMs), within(leaseMs));
  }

  release(ticket: string): boolean {
    return this.lock.release(ticket);
  }
}
