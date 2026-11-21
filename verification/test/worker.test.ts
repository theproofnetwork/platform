/** The worker loop: recovery at start (F-005-AC7), then regular ticks. */
import { describe, expect, it } from 'vitest';
import { startWorker } from '../src/worker.ts';
import { FakeRunner, harness, runnerJob } from './f005-helpers.ts';

const until = async (condition: () => boolean | Promise<boolean>, timeoutMs = 2_000) => {
  const end = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe('startWorker', () => {
  it('F-005-AC7: recovers interrupted runs first, then ticks until the verdict is in', async () => {
    const runner = new FakeRunner(() => ({ verdict: 'rejected' }), { autoFinish: false });
    const before = harness(() => 'infrastructure_error', { runner });
    const { id } = await before.service.submit(runnerJob());
    await before.service.tick(); // sent, then the platform "crashes"

    const after = harness(() => 'infrastructure_error', { runner, store: before.store });
    const worker = startWorker(after.service, { intervalMs: 5 });
    await worker.started;
    expect(runner.requests).toEqual([`${id}:1`, `${id}:1`]); // re-sent with the same key
    runner.finish('run-0');
    await until(async () => (await after.service.get(id))?.status === 'done');
    await worker.stop();
    expect(runner.created).toHaveLength(1);
  });

  it('reports a failing tick and keeps going', async () => {
    const h = harness(() => ({ verdict: 'rejected' }));
    const errors: unknown[] = [];
    let failOnce = true;
    const original = h.service.tick.bind(h.service);
    h.service.tick = async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('boom');
      }
      return original();
    };
    const { id } = await h.service.submit(runnerJob());
    const worker = startWorker(h.service, { intervalMs: 5, onError: (e) => errors.push(e) });
    await until(async () => (await h.service.get(id))?.status === 'done');
    await worker.stop();
    expect(errors).toHaveLength(1);
  });
});
