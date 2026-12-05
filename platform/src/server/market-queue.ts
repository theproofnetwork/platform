/**
 * The queue in front of a market's writers (#363, step 2): who goes next. Pure and with no Cloudflare in it, so that
 * the Durable Object (`market-queue-do.ts`), the tests and the load script (`scripts/load-market.ts`) all run the
 * same code.
 *
 * **It decides an order, never a result.** A holder runs its own transaction, which takes the market's row lock
 * (`engine.ts`, "Lock order") as it always did. What a queue lost, forgot or granted twice changes nothing but the
 * order in which orders arrive at that lock: the money is settled by the database, not here.
 *
 * One holder at a time, the rest first in, first out. A turn is a lease: not given back in `leaseMs` (a lost release,
 * a Worker that was cancelled), it passes to the next, so one dead holder stalls a market for the lease at most.
 */

export const DEFAULT_MAX_WAIT_MS = 10_000;
/** Longer than a trade takes, shorter than a lost release is worth waiting for (the database's own limit is 15 s). */
export const DEFAULT_LEASE_MS = 5_000;
export const DEFAULT_MAX_WAITING = 500;

interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Waiter {
  leaseMs: number;
  timer: unknown;
  grant(ticket: string | null): void;
}

export class MarketLock {
  private holder: { ticket: string; timer: unknown } | null = null;
  private readonly waiting: Waiter[] = [];

  constructor(
    private readonly maxWaiting: number = DEFAULT_MAX_WAITING,
    private readonly timers: Timers = realTimers,
    private readonly newTicket: () => string = () => crypto.randomUUID(),
  ) {}

  /**
   * Waits for the turn, and returns its ticket. `null` when the turn did not come in `maxWaitMs`, or too many
   * already wait: the caller then goes on without one, as if there were no queue.
   */
  acquire(maxWaitMs: number, leaseMs: number): Promise<string | null> {
    if (!this.holder) return Promise.resolve(this.grant(leaseMs));
    if (this.waiting.length >= this.maxWaiting) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        leaseMs,
        timer: this.timers.set(() => {
          const at = this.waiting.indexOf(waiter);
          if (at >= 0) this.waiting.splice(at, 1);
          resolve(null);
        }, maxWaitMs),
        grant: resolve,
      };
      this.waiting.push(waiter);
    });
  }

  /** Gives the turn back. A ticket that is not the holder's (already released, or expired) does nothing. */
  release(ticket: string): boolean {
    if (this.holder?.ticket !== ticket) return false;
    this.passOn();
    return true;
  }

  /** Nobody holds it and nobody waits: the object can be forgotten. */
  get idle(): boolean {
    return !this.holder && this.waiting.length === 0;
  }

  get waitingCount(): number {
    return this.waiting.length;
  }

  private grant(leaseMs: number): string {
    const ticket = this.newTicket();
    this.holder = { ticket, timer: this.timers.set(() => this.release(ticket), leaseMs) };
    return ticket;
  }

  private passOn(): void {
    if (this.holder) this.timers.clear(this.holder.timer);
    this.holder = null;
    const next = this.waiting.shift();
    if (!next) return;
    this.timers.clear(next.timer);
    next.grant(this.grant(next.leaseMs));
  }
}

/**
 * What the runner asks of a queue, wherever it lives: a Durable Object per market on Cloudflare (`worker.ts`), the
 * locks of `LocalQueue` in a test or the load script.
 */
export interface MarketQueueClient {
  acquire(marketId: string, maxWaitMs: number, leaseMs: number): Promise<string | null>;
  release(marketId: string, ticket: string): Promise<void>;
}

/** One `MarketLock` per market, in this process. The stand-in for the Durable Objects, with the same behaviour. */
export class LocalQueue implements MarketQueueClient {
  private readonly locks = new Map<string, MarketLock>();

  constructor(
    private readonly maxWaiting?: number,
    private readonly timers?: Timers,
  ) {}

  acquire(marketId: string, maxWaitMs: number, leaseMs: number): Promise<string | null> {
    let lock = this.locks.get(marketId);
    if (!lock) this.locks.set(marketId, (lock = new MarketLock(this.maxWaiting, this.timers)));
    return lock.acquire(maxWaitMs, leaseMs);
  }

  async release(marketId: string, ticket: string): Promise<void> {
    const lock = this.locks.get(marketId);
    if (!lock) return;
    lock.release(ticket);
    if (lock.idle) this.locks.delete(marketId);
  }
}

/** The part of a Durable Object namespace the runner uses, so that a test can stand one in. */
export interface MarketQueueNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): {
    acquire(maxWaitMs: number, leaseMs: number): Promise<string | null>;
    release(ticket: string): Promise<boolean | void>;
  };
}

/** One Durable Object a market (`MarketQueue`, named by the market's id): its address is its name, nothing is stored. */
export function durableQueue(namespace: MarketQueueNamespace): MarketQueueClient {
  const stub = (marketId: string) => namespace.get(namespace.idFromName(marketId));
  return {
    acquire: (marketId, maxWaitMs, leaseMs) => stub(marketId).acquire(maxWaitMs, leaseMs),
    release: async (marketId, ticket) => void (await stub(marketId).release(ticket)),
  };
}
