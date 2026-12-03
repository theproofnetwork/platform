import { describe, expect, it, vi } from 'vitest';
import { background, invocation, onWorkers, scoped } from '@/server/runtime';

describe('scoped', () => {
  it('makes one value per process in Node', () => {
    const factory = vi.fn(() => ({}));
    const get = scoped(factory);
    expect(get()).toBe(get());
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('never keeps a value across requests on Workers', () => {
    const get = scoped(
      () => ({}),
      () => true,
    );
    expect(get()).not.toBe(get());
  });

  it('makes nothing until it is asked, and remembers an empty value', () => {
    const factory = vi.fn(() => undefined);
    const get = scoped(factory);
    expect(factory).not.toHaveBeenCalled();
    get();
    get();
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('retries a factory that threw', () => {
    let calls = 0;
    const get = scoped(() => {
      if (calls++ === 0) throw new Error('no database yet');
      return 'ok';
    });
    expect(() => get()).toThrow('no database yet');
    expect(get()).toBe('ok');
  });

  it('knows it is not on Workers here', () => expect(onWorkers()).toBe(false));
});

describe('background', () => {
  it('runs the work, and logs a failure instead of throwing it, sync or async', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ran = vi.fn(async () => {});
    background('fine', ran);
    background('rejects', async () => Promise.reject(new Error('a')));
    background('throws', () => {
      throw new Error('b');
    });
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(2));
    expect(ran).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});

describe('an invocation without a request (#305)', () => {
  it('F-305-AC4 keeps what it leaves to the background alive: the work goes to its waitUntil', async () => {
    const kept: Promise<unknown>[] = [];
    let finish = () => {};
    const ran = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    await invocation({ waitUntil: (p) => kept.push(p) }, async () => {
      await Promise.resolve();
      background('wake', ran);
    });
    // The invocation has returned; its work is still running, and Workers waits for it.
    expect(kept).toHaveLength(1);
    let settled = false;
    void kept[0].then(() => (settled = true));
    await vi.waitFor(() => expect(ran).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);
    finish();
    await kept[0];
    expect(settled).toBe(true);
  });

  it('F-305-AC4 hands nothing to an invocation that has ended, nor outside one', async () => {
    const kept: Promise<unknown>[] = [];
    await invocation({ waitUntil: (p) => kept.push(p) }, async () => {});
    const ran = vi.fn(async () => {});
    background('later', ran);
    await vi.waitFor(() => expect(ran).toHaveBeenCalledTimes(1));
    expect(kept).toEqual([]);
  });
});
