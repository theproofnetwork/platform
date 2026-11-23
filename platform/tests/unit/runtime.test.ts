import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { generateValidator } from '../../scripts/validators';
import { background, onWorkers, scoped } from '@/server/runtime';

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

describe('job.validate.js', () => {
  it('is generated from the current job schema', () => {
    expect(readFileSync('src/server/verification/job.validate.js', 'utf8')).toBe(generateValidator());
  });

  it('generates no code at runtime, which Workers forbids', () => {
    expect(readFileSync('src/server/verification/job.validate.js', 'utf8')).not.toMatch(
      /new Function|\beval\(|require\(/,
    );
  });
});
