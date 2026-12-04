import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  durableQueue,
  LocalQueue,
  MarketLock,
  type MarketQueueClient,
  type MarketQueueNamespace,
} from '@/server/market-queue';
import {
  chooseRunner,
  createMarketRunner,
  inlineRunner,
  isolatedRunner,
  parseRunnerMode,
  RATE_TTL_MS,
  SETTINGS_TTL_MS,
  type RunnerWorld,
} from '@/server/market-runner';
import { cleanOverrides, overridesChangeError } from '@/server/runner-settings';

/**
 * Issue #363, step 2: the market runner is ready and off. The selector (modes, a market's own choice, the threshold,
 * and that nothing is on by default), the queue that serialises the writers of one market, and what happens when the
 * queue fails: the order runs inline, once, and its own errors are its own.
 */

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('the mode of the Worker (issue #363)', () => {
  it('F-363-runner-mode-default: unset, empty or a word nobody knows is inline, so a typo can only turn it off', () => {
    for (const raw of [undefined, null, '', '  ', 'inlin', 'on', 'true', 'ISOLATE', '1']) {
      expect(parseRunnerMode(raw), String(raw)).toBe('inline');
    }
  });

  it('F-363-runner-mode-words: the three words, in any case and with spaces around', () => {
    expect(parseRunnerMode('inline')).toBe('inline');
    expect(parseRunnerMode('isolated')).toBe('isolated');
    expect(parseRunnerMode(' Auto ')).toBe('auto');
    expect(parseRunnerMode('ISOLATED')).toBe('isolated');
  });
});

describe('which runner a market gets (issue #363)', () => {
  const choose = (
    mode: 'inline' | 'isolated' | 'auto',
    override: 'inline' | 'isolated' | null,
    threshold: number,
    rate: number,
  ) => chooseRunner({ mode, override, threshold, ordersPerMinute: async () => rate });

  it('F-363-runner-selector-inline: mode inline is off whatever the settings say, and reads nothing', async () => {
    const rate = vi.fn(async () => 1_000_000);
    for (const override of [null, 'isolated', 'inline'] as const) {
      expect(await chooseRunner({ mode: 'inline', override, threshold: 1, ordersPerMinute: rate })).toBe('inline');
    }
    expect(rate).not.toHaveBeenCalled();
  });

  it('F-363-runner-selector-isolated: mode isolated queues every market except one an admin chose inline', async () => {
    expect(await choose('isolated', null, 0, 0)).toBe('isolated');
    expect(await choose('isolated', 'isolated', 0, 0)).toBe('isolated');
    expect(await choose('isolated', 'inline', 0, 0)).toBe('inline');
  });

  it('F-363-runner-selector-auto: a market is isolated when its rate is above the threshold; 0 is never, and a choice wins', async () => {
    // Threshold 0, the default: never, however busy, and the rate is not even looked up.
    const rate = vi.fn(async () => 5_000);
    expect(await chooseRunner({ mode: 'auto', override: null, threshold: 0, ordersPerMinute: rate })).toBe('inline');
    expect(rate).not.toHaveBeenCalled();
    // Above, not at, the threshold.
    expect(await choose('auto', null, 100, 100)).toBe('inline');
    expect(await choose('auto', null, 100, 101)).toBe('isolated');
    expect(await choose('auto', null, 100, 0)).toBe('inline');
    // A market's own choice wins over its rate, both ways, and over a threshold of 0.
    expect(await choose('auto', 'isolated', 0, 0)).toBe('isolated');
    expect(await choose('auto', 'isolated', 100, 1)).toBe('isolated');
    expect(await choose('auto', 'inline', 100, 9_999)).toBe('inline');
  });

  it('F-363-runner-overrides-clean: what is stored by hand and is no market id with a choice is dropped, never an error', () => {
    expect(
      cleanOverrides({ [A]: 'isolated', [B.toUpperCase()]: 'inline', nope: 'isolated', [A.replace('1', '3')]: 'x' }),
    ).toEqual({
      [A]: 'isolated',
      [B]: 'inline',
    });
    for (const odd of [null, undefined, 'isolated', 7, [A], true]) expect(cleanOverrides(odd)).toEqual({});
    expect(overridesChangeError({ [A]: 'isolated', [B]: null })).toBeNull();
    expect(overridesChangeError({ 'not-an-id': 'isolated' })).toMatch(/by their id/);
    expect(overridesChangeError({ [A]: 'both' })).toMatch(/inline/);
  });
});

/** A world with nothing on: the mode, and a record of what was read. */
function world(over: Partial<RunnerWorld> & { mode: RunnerWorld['mode'] }) {
  const reads = { settings: 0, rate: 0 };
  const w: RunnerWorld = {
    settings: async () => {
      reads.settings++;
      return { threshold: 0, overrides: {} };
    },
    ordersPerMinute: async () => {
      reads.rate++;
      return 0;
    },
    queue: () => null,
    ...over,
  };
  return { w, reads };
}

describe('off: the inline path is what the code did before (issue #363)', () => {
  it('F-363-runner-off: in mode inline the call is the function, with its arguments, and nothing else is touched', async () => {
    const queue = { acquire: vi.fn(), release: vi.fn() };
    const { w, reads } = world({ mode: () => 'inline', queue: () => queue as unknown as MarketQueueClient });
    const runner = createMarketRunner(w);
    const fn = vi.fn(async (a: number, b: string) => `${a}${b}`);
    expect(await runner.run(A, fn, 7, 'x')).toBe('7x');
    expect(fn).toHaveBeenCalledExactlyOnceWith(7, 'x');
    expect(reads).toEqual({ settings: 0, rate: 0 });
    expect(queue.acquire).not.toHaveBeenCalled();
    expect(runner.stats).toEqual({ inline: 0, isolated: 0, fellBack: 0 });
  });

  it('F-363-runner-off-errors: an error of the function comes out as it is, the same object', async () => {
    const boom = Object.assign(new Error('insufficient_balance'), { code: 'insufficient_balance' });
    const { w } = world({ mode: () => 'inline' });
    await expect(createMarketRunner(w).run(A, async () => Promise.reject(boom))).rejects.toBe(boom);
    await expect(inlineRunner.run(A, async () => Promise.reject(boom))).rejects.toBe(boom);
  });

  it('F-363-runner-off-by-default: with the threshold 0 and no choice, auto is inline too, and an unset environment is off', async () => {
    const queue = { acquire: vi.fn(), release: vi.fn() };
    const { w } = world({ mode: () => 'auto', queue: () => queue as unknown as MarketQueueClient });
    const runner = createMarketRunner(w);
    expect(await runner.run(A, async () => 'done')).toBe('done');
    expect(queue.acquire).not.toHaveBeenCalled();
    expect(runner.stats.inline).toBe(1);
    // The Worker's own world reads `MARKET_RUNNER`: unset, it is off (the module-level default of `runForMarket`).
    vi.stubEnv('MARKET_RUNNER', '');
    const { runForMarket } = await import('@/server/market-runner');
    expect(await runForMarket(A, async (n: number) => n + 1, 1)).toBe(2);
    vi.unstubAllEnvs();
  });
});

describe('the queue serialises the writers of one market (issue #363)', () => {
  /** A function that records when it starts and ends, and takes `ms` of the (fake) clock. */
  function job(log: string[], name: string, ms: number, running: { now: number; max: number }) {
    return async () => {
      log.push(`start ${name}`);
      running.now++;
      running.max = Math.max(running.max, running.now);
      await new Promise((resolve) => setTimeout(resolve, ms));
      running.now--;
      log.push(`end ${name}`);
      return name;
    };
  }

  it('F-363-runner-serial: orders on one market run one at a time, in the order they asked; two markets do not wait for each other', async () => {
    vi.useFakeTimers();
    const queue = new LocalQueue();
    const { w } = world({ mode: () => 'isolated', queue: () => queue });
    const runner = createMarketRunner(w, Date.now);
    const log: string[] = [];
    const one = { now: 0, max: 0 };
    const other = { now: 0, max: 0 };
    const results = Promise.all([
      runner.run(A, job(log, 'a1', 50, one)),
      runner.run(A, job(log, 'a2', 50, one)),
      runner.run(A, job(log, 'a3', 50, one)),
      runner.run(B, job(log, 'b1', 50, other)),
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await results).toEqual(['a1', 'a2', 'a3', 'b1']);
    expect(one.max).toBe(1);
    // Market B ran while A's orders were queued: it started before A's second.
    expect(log.indexOf('start b1')).toBeLessThan(log.indexOf('start a2'));
    // A's, in the order they asked: each ends before the next starts.
    expect(log.filter((l) => l.endsWith(' a1') || l.endsWith(' a2') || l.endsWith(' a3'))).toEqual([
      'start a1',
      'end a1',
      'start a2',
      'end a2',
      'start a3',
      'end a3',
    ]);
    expect(runner.stats).toEqual({ inline: 0, isolated: 4, fellBack: 0 });
  });

  it('F-363-runner-serial-releases: a function that fails gives the turn back, and the next one runs', async () => {
    const queue = new LocalQueue();
    const { w } = world({ mode: () => 'isolated', queue: () => queue });
    const runner = createMarketRunner(w);
    const boom = new Error('slippage_exceeded');
    const failing = runner.run(A, async () => Promise.reject(boom));
    const next = runner.run(A, async () => 'next');
    await expect(failing).rejects.toBe(boom);
    expect(await next).toBe('next');
  });
});

describe('a queue that fails never changes the outcome of the order (issue #363)', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

  it('F-363-runner-fallback-error: the queue throws: the function runs inline, once, and its result comes back', async () => {
    quiet();
    const queue: MarketQueueClient = {
      acquire: vi.fn(async () => Promise.reject(new Error('Durable Object is overloaded'))),
      release: vi.fn(async () => {}),
    };
    const { w } = world({ mode: () => 'isolated', queue: () => queue });
    const runner = createMarketRunner(w);
    const fn = vi.fn(async () => 'filled');
    expect(await runner.run(A, fn)).toBe('filled');
    expect(fn).toHaveBeenCalledTimes(1);
    // It had no turn, so it gives none back.
    expect(queue.release).not.toHaveBeenCalled();
    expect(runner.stats).toEqual({ inline: 0, isolated: 1, fellBack: 1 });
  });

  it('F-363-runner-fallback-busy: no turn in time, or too many waiting: inline, once', async () => {
    quiet();
    const queue: MarketQueueClient = { acquire: async () => null, release: vi.fn(async () => {}) };
    const { w } = world({ mode: () => 'isolated', queue: () => queue });
    const fn = vi.fn(async () => 1);
    expect(await createMarketRunner(w).run(A, fn)).toBe(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(queue.release).not.toHaveBeenCalled();
  });

  it('F-363-runner-fallback-silent: a queue that never answers is given up on after the wait and a little, and a late turn is given back', async () => {
    vi.useFakeTimers();
    quiet();
    let answer!: (ticket: string | null) => void;
    const release = vi.fn(async () => {});
    const queue: MarketQueueClient = {
      acquire: () => new Promise((resolve) => (answer = resolve)),
      release,
    };
    const { w } = world({ mode: () => 'isolated', queue: () => queue, isolated: { maxWaitMs: 1_000 } });
    const fn = vi.fn(async () => 'ran');
    const result = createMarketRunner(w).run(A, fn);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(await result).toBe('ran');
    expect(fn).toHaveBeenCalledTimes(1);
    // The turn arrives after all: nobody holds it, so it is given back at once and does not hold the market for its lease.
    answer('late-ticket');
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledExactlyOnceWith(A, 'late-ticket');
  });

  it('F-363-runner-fallback-release: a release that fails changes nothing for the order that held the turn', async () => {
    const error = quiet();
    const queue: MarketQueueClient = {
      acquire: async () => 'ticket',
      release: vi.fn(async () => Promise.reject(new Error('gone'))),
    };
    const after = vi.fn();
    const runner = isolatedRunner(queue, undefined, { after });
    expect(await runner.run(A, async () => 'ok')).toBe('ok');
    expect(queue.release).toHaveBeenCalledExactlyOnceWith(A, 'ticket');
    // The release was handed over to be waited for in the background, with its failure already caught.
    await after.mock.calls[0][0];
    expect(error).toHaveBeenCalled();
  });

  it('F-363-runner-fallback-unbound: isolated without a binding is inline, and says so once', async () => {
    const error = quiet();
    const { w } = world({ mode: () => 'isolated', queue: () => null });
    const runner = createMarketRunner(w);
    expect(await runner.run(A, async () => 1)).toBe(1);
    expect(await runner.run(B, async () => 2)).toBe(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(runner.stats).toEqual({ inline: 2, isolated: 0, fellBack: 0 });
  });

  it('F-363-runner-fallback-unreadable: a setting or a rate that cannot be read is inline, never an error for the order', async () => {
    quiet();
    const queue = { acquire: vi.fn(), release: vi.fn() };
    const failingSettings = world({
      mode: () => 'auto',
      queue: () => queue as unknown as MarketQueueClient,
      settings: async () => Promise.reject(new Error('db down')),
    });
    expect(await createMarketRunner(failingSettings.w).run(A, async () => 'a')).toBe('a');
    const failingRate = world({
      mode: () => 'auto',
      queue: () => queue as unknown as MarketQueueClient,
      settings: async () => ({ threshold: 10, overrides: {} }),
      ordersPerMinute: async () => Promise.reject(new Error('db down')),
    });
    expect(await createMarketRunner(failingRate.w).run(A, async () => 'b')).toBe('b');
    expect(queue.acquire).not.toHaveBeenCalled();
  });
});

describe('what the Worker reads is kept for a few seconds (issue #363)', () => {
  it('F-363-runner-cache: what was read stays for its time, and a change of the setting or the rate is seen after it', async () => {
    let clock = 0;
    let threshold = 100;
    let rate = 50;
    const { w } = world({
      mode: () => 'auto',
      queue: () => new LocalQueue(),
      settings: async () => ({ threshold, overrides: {} }),
      ordersPerMinute: async () => rate,
    });
    const runner = createMarketRunner(w, () => clock);
    expect(await runner.kindFor(A)).toBe('inline');
    // The threshold falls below the rate, but what was read is still good.
    threshold = 10;
    clock += Math.min(SETTINGS_TTL_MS, RATE_TTL_MS) - 1;
    expect(await runner.kindFor(A)).toBe('inline');
    clock += 2;
    expect(await runner.kindFor(A)).toBe('isolated');
    // The market calms down: seen once its rate is read again.
    rate = 5;
    clock += RATE_TTL_MS - 1;
    expect(await runner.kindFor(A)).toBe('isolated');
    clock += 2;
    expect(await runner.kindFor(A)).toBe('inline');
  });

  it('F-363-runner-cache-reads: ten orders a moment apart ask for the settings once and the rate once', async () => {
    let clock = 0;
    const settings = vi.fn(async () => ({ threshold: 100, overrides: {} }));
    const rate = vi.fn(async () => 5);
    const { w } = world({ mode: () => 'auto', settings, ordersPerMinute: rate });
    const runner = createMarketRunner(w, () => clock);
    for (let i = 0; i < 10; i++) {
      clock += 10;
      await runner.run(A, async () => i);
    }
    expect(settings).toHaveBeenCalledTimes(1);
    expect(rate).toHaveBeenCalledTimes(1);
  });
});

describe('the lock that decides whose turn it is (issue #363)', () => {
  it('F-363-runner-lock-fifo: first in, first out, one holder at a time', async () => {
    const lock = new MarketLock();
    const first = (await lock.acquire(1_000, 1_000))!;
    const order: string[] = [];
    const second = lock.acquire(1_000, 1_000).then((t) => (order.push('second'), t));
    const third = lock.acquire(1_000, 1_000).then((t) => (order.push('third'), t));
    await Promise.resolve();
    expect(order).toEqual([]);
    expect(lock.release(first)).toBe(true);
    const t2 = (await second)!;
    expect(order).toEqual(['second']);
    expect(lock.release(t2)).toBe(true);
    const t3 = (await third)!;
    expect(order).toEqual(['second', 'third']);
    lock.release(t3);
    expect(lock.idle).toBe(true);
  });

  it('F-363-runner-lock-lease: a turn not given back passes on after its lease, and the late release of the old one does nothing', async () => {
    vi.useFakeTimers();
    const lock = new MarketLock();
    const lost = (await lock.acquire(10_000, 500))!;
    const next = lock.acquire(10_000, 500);
    await vi.advanceTimersByTimeAsync(499);
    expect(lock.waitingCount).toBe(1);
    await vi.advanceTimersByTimeAsync(2);
    const got = (await next)!;
    expect(got).not.toBe(lost);
    // The lost holder comes back: its ticket is not the holder's any more.
    expect(lock.release(lost)).toBe(false);
    expect(lock.release('never-given')).toBe(false);
    expect(lock.release(got)).toBe(true);
    expect(lock.release(got)).toBe(false);
  });

  it('F-363-runner-lock-limits: no turn in the wait is null, and the queue is bounded', async () => {
    vi.useFakeTimers();
    const lock = new MarketLock(2);
    const held = (await lock.acquire(1_000, 60_000))!;
    const w1 = lock.acquire(300, 1_000);
    const w2 = lock.acquire(1_000, 1_000);
    // A third waiter finds the queue full, at once.
    expect(await lock.acquire(1_000, 1_000)).toBeNull();
    await vi.advanceTimersByTimeAsync(301);
    expect(await w1).toBeNull();
    expect(lock.waitingCount).toBe(1);
    lock.release(held);
    expect(typeof (await w2)).toBe('string');
  });

  it('F-363-runner-local-queue: a market with nobody in it is forgotten, and the durable adapter names the object by the market', async () => {
    const queue = new LocalQueue();
    const t = (await queue.acquire(A, 1_000, 1_000))!;
    await queue.release(A, t);
    expect((queue as unknown as { locks: Map<string, unknown> }).locks.size).toBe(0);
    const calls: string[] = [];
    const namespace: MarketQueueNamespace = {
      idFromName: (name) => ({ name }),
      get: (id) => ({
        acquire: async (wait, lease) => (calls.push(`acquire ${(id as { name: string }).name} ${wait} ${lease}`), 'T'),
        release: async (ticket) => void calls.push(`release ${(id as { name: string }).name} ${ticket}`),
      }),
    };
    const durable = durableQueue(namespace);
    expect(await durable.acquire(A, 10_000, 5_000)).toBe('T');
    await durable.release(A, 'T');
    expect(calls).toEqual([`acquire ${A} 10000 5000`, `release ${A} T`]);
  });
});

describe('the deployment declares the queue only when it is switched on (issue #363)', () => {
  type Worker = {
    exports?: Record<string, { type: string; storage: string }>;
    env: Record<string, { type: string; value?: string; exportName?: string }>;
  };
  async function workerFor(runner: string | undefined): Promise<Worker> {
    vi.resetModules();
    if (runner === undefined) delete process.env.MARKET_RUNNER;
    else vi.stubEnv('MARKET_RUNNER', runner);
    const { default: config } = await import('../../cloudflare.config');
    return (config as unknown as { worker: Worker }).worker;
  }

  it('F-363-runner-config: unset, empty, inline or a word nobody knows is off, with no Durable Object and no binding; isolated and auto add both', async () => {
    for (const raw of [undefined, '', 'inline', 'isolatd', 'on']) {
      const worker = await workerFor(raw);
      expect(worker.exports, String(raw)).toBeUndefined();
      expect(worker.env.MARKET_QUEUE, String(raw)).toBeUndefined();
      expect(worker.env.MARKET_RUNNER).toMatchObject({ type: 'text', value: 'inline' });
    }
    for (const [raw, mode] of [
      ['isolated', 'isolated'],
      [' Auto ', 'auto'],
    ]) {
      const worker = await workerFor(raw);
      expect(worker.exports).toEqual({ MarketQueue: { type: 'durable-object', storage: 'sqlite' } });
      expect(worker.env.MARKET_QUEUE).toMatchObject({ type: 'durable-object', exportName: 'MarketQueue' });
      expect(worker.env.MARKET_RUNNER).toMatchObject({ value: mode });
    }
  });
});
