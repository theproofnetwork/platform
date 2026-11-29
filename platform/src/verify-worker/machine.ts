/**
 * The disk a node needs for a job of `diskMb`: the executor reserves this much before it starts
 * one (`executor/src/job.rs`, `room`), for what the job writes, its inputs, what is taken of its
 * output and that packed. Kept equal to the executor's arithmetic; its per-step logs are in the slack.
 */
export function reservedMb(diskMb: number): number {
  return Math.floor((diskMb * 33) / 8) + 64;
}

/**
 * Beside a job: the system, the tools image, the job's own image and the logs of its steps. Not all
 * of it is there to use: on ext4 with its defaults, about 7 GiB of a 99 GiB volume goes to the file
 * system itself (measured in the review of PR #57), so this is no spare room.
 */
export const BASE_GIB = 18;

/** The most a node's volume may have: the IAM policy's limit (`infra/aws/runner-nodes.yaml`). */
export const MAX_DISK_GIB = 150;

/** The volume a machine needs so that a job of its advertised `diskMb` fits on it. */
export function diskGbFor(diskMb: number): number {
  const gib = Math.ceil(reservedMb(diskMb) / 1024) + BASE_GIB;
  if (gib > MAX_DISK_GIB) throw new Error(`a job of ${diskMb} MiB needs ${gib} GiB, more than ${MAX_DISK_GIB}`);
  return gib;
}

/** The machine of both pools, as long as the AWS account is on the free plan: 2 CPUs, 8 GB. */
export const MACHINE = {
  type: 'm7i-flex.large',
  // `diskMb` is the largest job it takes; its volume is sized for that (`diskGbFor`). The Lean verifier's tests
  // (theproofnetwork/lean-verifier) read this line to check its groups fit: keep it one `{ cpus, memoryMb, diskMb }`.
  capacity: { cpus: 2, memoryMb: 7_000, diskMb: 20_000 },
  // With its disk and address.
  pricePerHourMicro: 115_000n,
};
