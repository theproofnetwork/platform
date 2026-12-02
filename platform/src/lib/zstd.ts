/**
 * The header of a zstd frame (RFC 8878, 3.1.1), read without decompressing anything: what an upload of format
 * `zstd` must start with (#33). Only its first frame is read, so this is a check of the format and of what a
 * decompressor would be asked for at first, not a limit by itself: the verifier's step decompresses with a memory
 * limit of its own, and the node limits what it writes.
 */

/** Enough of a file for any frame header: magic, descriptor, window, dictionary id and content size. */
export const ZSTD_HEADER_BYTES = 18;

export type ZstdHeader =
  { ok: true; windowBytes: number; contentBytes: number | null } | { ok: false; problem: string };

const MAGIC = 0xfd2fb528;

export function zstdHeader(bytes: Uint8Array): ZstdHeader {
  const fail = (problem: string): ZstdHeader => ({ ok: false, problem });
  if (bytes.length < 6) return fail('it is too short for a zstd frame');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC) return fail('it does not start with a zstd frame');
  const descriptor = bytes[4];
  const contentFlag = descriptor >> 6;
  const singleSegment = (descriptor >> 5) & 1;
  if ((descriptor >> 3) & 1) return fail('its frame header has a reserved bit set');
  const dictionaryFlag = descriptor & 3;
  if (dictionaryFlag !== 0) return fail('it needs a dictionary');
  let at = 5;
  let windowBytes: number | null = null;
  if (!singleSegment) {
    const w = bytes[at++];
    const log = 10 + (w >> 3);
    const base = 2 ** log;
    windowBytes = base + (base / 8) * (w & 7);
  }
  const contentSize = [singleSegment ? 1 : 0, 2, 4, 8][contentFlag];
  if (bytes.length < at + contentSize) return fail('it is too short for a zstd frame');
  let contentBytes: number | null = null;
  if (contentSize === 1) contentBytes = bytes[at];
  else if (contentSize === 2) contentBytes = view.getUint16(at, true) + 256;
  else if (contentSize === 4) contentBytes = view.getUint32(at, true);
  else if (contentSize === 8) {
    const size = view.getBigUint64(at, true);
    contentBytes = size > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(size);
  }
  // One segment: the window is the whole content.
  return { ok: true, windowBytes: windowBytes ?? contentBytes ?? 0, contentBytes };
}
