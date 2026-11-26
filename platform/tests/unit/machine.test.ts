import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BASE_GIB, diskGbFor, MACHINE, MAX_DISK_GIB, reservedMb } from '@/verify-worker/machine';

describe('a node’s disk', () => {
  it('reserves what the executor reserves', () => {
    // executor/src/job.rs: (disk_mb * 33 / 8 + 64) MiB
    expect(reservedMb(20_000)).toBe(82_564);
    expect(reservedMb(7)).toBe(28 + 64);
  });

  it('fits the largest job the pools advertise, beside the system and images', () => {
    const gib = diskGbFor(MACHINE.capacity.diskMb);
    expect(gib * 1024).toBeGreaterThanOrEqual(reservedMb(MACHINE.capacity.diskMb) + BASE_GIB * 1024);
    expect(gib).toBeLessThanOrEqual(MAX_DISK_GIB);
  });

  it('refuses a machine the IAM policy would not start', () => {
    expect(() => diskGbFor(40_000)).toThrow(/more than 150/);
  });

  it('takes every group of the Lean verifier', () => {
    const script = readFileSync(new URL('../../../verifiers/lean-v2/make_manifest.py', import.meta.url), 'utf8');
    const disks = [...script.matchAll(/"diskMb":\s*(\d+)/g)].map((m) => Number(m[1]));
    expect(disks.length).toBeGreaterThan(0);
    for (const disk of disks) expect(disk).toBeLessThanOrEqual(MACHINE.capacity.diskMb);
  });
});
